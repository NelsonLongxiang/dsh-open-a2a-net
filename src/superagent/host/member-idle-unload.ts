/**
 * #990: unload a local member whose runtime has been idle past a threshold
 * and that has no in-flight ticket or queued turn.
 *
 * The installed host exposes no public session dispose/unload/close API.
 * `SessionController.resolveAgent` resumes a cold session; `AgentHandle.dispose`
 * is only available to the owner that created the handle. This path therefore
 * disposes the unique Cordis effect labeled `agentLoop.lifecycle(<id>)`, the
 * same ownership the host tears down when a session closes. Disposing that
 * outer effect releases runtime residency. It does not delete session
 * persistence, team tickets, or team goals. The next assignment wakes the
 * member through the normal `resolveAgent` resume.
 *
 * Rollback switch: `superagentIdleUnload: false` (or the process env
 * `DSH_SUPERAGENT_IDLE_UNLOAD=0`, which forces the same switch off).
 */
export const IDLE_UNLOAD_SWITCH = 'superagentIdleUnload'
export const IDLE_UNLOAD_ENV = 'DSH_SUPERAGENT_IDLE_UNLOAD'
export const DEFAULT_IDLE_UNLOAD_HOURS = 4
export const IDLE_UNLOAD_MAX_HOURS = 168
export const IDLE_UNLOAD_SWEEP_INTERVAL_MS = 5 * 60 * 1000
/** Upper bound on the warm-up resume after a release; a slower resume is left to the next assignment. */
export const IDLE_UNLOAD_PREWARM_TIMEOUT_MS = 30 * 1000

export type IdleGoalPhase = 'none' | 'active' | 'paused' | 'blocked' | 'complete' | 'unknown'

export interface IdleUnloadMember {
  readonly sessionId: string
  readonly role: string
  readonly loaded: boolean
  readonly archived: boolean
  readonly busy: boolean | undefined
  readonly idleSinceMs: number | undefined
  readonly queues: { readonly queued: number; readonly steered: number } | undefined
  readonly castQueued: number | undefined
  readonly shellJobsQuiet: boolean | undefined
  readonly executorBackgroundJobs: boolean | undefined
  readonly materializing: boolean | undefined
  readonly openTickets: number | undefined
  readonly pendingOutbox: number | undefined
  readonly pendingDecisions: number | undefined
  readonly unsettledTasks: boolean | undefined
  readonly goalPhase: IdleGoalPhase
}

/** The rollback switch. Unset env does not override config; `0`/`false`/`off` forces off. */
export function idleUnloadEnabled(configFlag: boolean | undefined, env: string | undefined = process.env[IDLE_UNLOAD_ENV]): boolean {
  if (env === '0' || env === 'false' || env === 'off') return false
  return configFlag !== false
}

/** Undefined means misconfigured: the sweep must not unload anyone. */
export function idleUnloadThresholdMs(hours: number | undefined): number | undefined {
  const value = hours === undefined ? DEFAULT_IDLE_UNLOAD_HOURS : hours
  if (!Number.isInteger(value) || value < 1 || value > IDLE_UNLOAD_MAX_HOURS) return undefined
  return value * 60 * 60 * 1000
}

/** Last activity is the newest event's own timestamp. Missing time fails closed; creation age is not idle time. */
export function lastActivityMs(events: { readonly length: number; at(index: number): unknown } | undefined): number | undefined {
  if (events === undefined || typeof events.length !== 'number' || events.length < 1 || typeof events.at !== 'function') return undefined
  const event = events.at(events.length - 1)
  const time = event !== null && typeof event === 'object' && 'time' in event ? event.time : undefined
  return typeof time === 'number' && Number.isFinite(time) ? time : undefined
}

export function unloadBlockers(member: IdleUnloadMember, nowMs: number, thresholdMs: number): string[] {
  const blocked: string[] = []
  if (member.role !== 'member') blocked.push('not-member')
  if (!member.loaded) blocked.push('not-loaded')
  if (member.archived) blocked.push('archived')
  if (member.busy === true) blocked.push('busy')
  else if (member.busy !== false) blocked.push('busy-unknown')
  if (member.idleSinceMs === undefined || !Number.isFinite(member.idleSinceMs) || member.idleSinceMs > nowMs) blocked.push('idle-unknown')
  else if (nowMs - member.idleSinceMs < thresholdMs) blocked.push('below-threshold')
  if (member.queues === undefined) blocked.push('queue-unknown')
  else if (member.queues.queued > 0 || member.queues.steered > 0) blocked.push('queue-non-empty')
  if (member.castQueued === undefined) blocked.push('cast-queue-unknown')
  else if (member.castQueued > 0) blocked.push('cast-queue-non-empty')
  if (member.shellJobsQuiet === false) blocked.push('active-shell-jobs')
  else if (member.shellJobsQuiet !== true) blocked.push('shell-jobs-unknown')
  if (member.executorBackgroundJobs === true) blocked.push('executor-background-jobs')
  else if (member.executorBackgroundJobs !== false) blocked.push('executor-jobs-unknown')
  if (member.materializing === true) blocked.push('materializing')
  else if (member.materializing !== false) blocked.push('materializing-unknown')
  if (member.openTickets === undefined) blocked.push('tickets-unknown')
  else if (member.openTickets !== 0) blocked.push('open-tickets')
  if (member.pendingOutbox === undefined) blocked.push('outbox-unknown')
  else if (member.pendingOutbox !== 0) blocked.push('pending-outbox')
  if (member.pendingDecisions === undefined) blocked.push('decisions-unknown')
  else if (member.pendingDecisions !== 0) blocked.push('pending-decisions')
  if (member.unsettledTasks === true) blocked.push('unsettled-tasks')
  else if (member.unsettledTasks !== false) blocked.push('tasks-unknown')
  if (member.goalPhase === 'active' || member.goalPhase === 'paused' || member.goalPhase === 'blocked') blocked.push('goal-' + member.goalPhase)
  else if (member.goalPhase !== 'none' && member.goalPhase !== 'complete') blocked.push('goal-unknown')
  return blocked
}

interface EffectFn {
  (): Promise<void> | void
  [key: symbol]: { readonly label?: string } | undefined
}

interface OwnerFiber {
  readonly _disposables?: Iterable<unknown>
  getEffects?: unknown
}

export function findLifecycleDispose(fibers: readonly OwnerFiber[], id: string, effectSymbol: symbol): { ok: true; dispose: () => Promise<void> } | { ok: false; reason: string } {
  if (id === '' || id.includes('\n') || id.includes('\r')) return { ok: false, reason: 'bad-id' }
  const ownerLabel = 'agentLoop.lifecycle(' + id + ')'
  const scopeLabel = 'agentLoop.scope(' + id + ')'
  const owners: EffectFn[] = []
  const scopes: EffectFn[] = []
  const seen = new Set<OwnerFiber>()
  for (const fiber of fibers) {
    if (seen.has(fiber)) continue
    seen.add(fiber)
    if (typeof fiber.getEffects !== 'function' || fiber._disposables == null || typeof fiber._disposables[Symbol.iterator] !== 'function') {
      return { ok: false, reason: 'lifecycle-unreadable' }
    }
    for (const dispose of fiber._disposables) {
      if (typeof dispose !== 'function') continue
      const label = (dispose as EffectFn)[effectSymbol]?.label
      if (label === ownerLabel) owners.push(dispose as EffectFn)
      else if (label === scopeLabel) scopes.push(dispose as EffectFn)
    }
  }
  const uniqueOwners = [...new Set(owners)]
  const uniqueScopes = [...new Set(scopes)]
  if (uniqueOwners.length !== 1 || uniqueScopes.length !== 1) return { ok: false, reason: 'lifecycle-not-unique' }
  const dispose = uniqueOwners[0]!
  return { ok: true, dispose: async () => { await dispose() } }
}

export interface IdleRuntimeHost {
  get(name: string): unknown
}

/** Drop one loaded session's runtime. Persistence, tickets and team goals are not deleted. */
export async function releaseIdleRuntime(ctx: IdleRuntimeHost, symbols: { readonly effect: symbol; readonly original: symbol }, id: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const raw = <T>(value: T): T => {
    if (value !== null && typeof value === 'object' && symbols.original in value) return (value as Record<symbol, T>)[symbols.original] ?? value
    return value
  }
  const loop = raw(ctx.get('agentLoop')) as { ctx?: { fiber?: OwnerFiber }; runtime?: { ctx?: { fiber?: OwnerFiber } } } | undefined
  const agents = ctx.get('agents') as { get?: (key: string) => { status?: unknown } | undefined } | undefined
  const sessions = ctx.get('sessions') as { get?: (key: string) => unknown } | undefined
  const controller = raw(ctx.get('sessionController')) as { ctx?: { fiber?: OwnerFiber }; agents?: { ctx?: { fiber?: OwnerFiber } }; commands?: { ctx?: { fiber?: OwnerFiber } } } | undefined
  const fibers = [controller?.ctx?.fiber, raw(controller?.agents)?.ctx?.fiber, raw(controller?.commands)?.ctx?.fiber, loop?.ctx?.fiber, loop?.runtime?.ctx?.fiber].filter((fiber): fiber is OwnerFiber => fiber != null)
  if (fibers.length === 0) return { ok: false, reason: 'lifecycle-unreadable' }
  const agent = agents?.get?.(id)
  if (agent == null) return { ok: false, reason: 'not-loaded' }
  if (agent.status !== 'idle') return { ok: false, reason: 'busy' }
  const found = findLifecycleDispose(fibers, id, symbols.effect)
  if (!found.ok) return found
  if (agents?.get?.(id) !== agent || agent.status !== 'idle') return { ok: false, reason: 'changed' }
  await found.dispose()
  if (agents?.get?.(id) != null || sessions?.get?.(id) != null) return { ok: false, reason: 'still-resident' }
  return { ok: true }
}

export interface IdleUnloadSweepDeps {
  readonly enabled: () => boolean
  readonly thresholdMs: () => number | undefined
  readonly nowMs?: () => number
  readonly members: () => readonly IdleUnloadMember[]
  readonly release: (sessionId: string) => Promise<{ ok: boolean; reason?: string }>
  readonly log?: (message: string) => void
}

/** Release at most one eligible member. Any probe uncertainty is a skip, not a release. */
export async function runIdleUnloadSweep(deps: IdleUnloadSweepDeps): Promise<{ unloaded: readonly string[]; skipped: number }> {
  if (!deps.enabled()) return { unloaded: [], skipped: 0 }
  const thresholdMs = deps.thresholdMs()
  if (thresholdMs === undefined) return { unloaded: [], skipped: 0 }
  const nowMs = (deps.nowMs ?? Date.now)()
  let skipped = 0
  let members: readonly IdleUnloadMember[]
  try { members = deps.members() } catch { return { unloaded: [], skipped: 0 } }
  for (const member of members) {
    if (unloadBlockers(member, nowMs, thresholdMs).length > 0) { skipped += 1; continue }
    let result: { ok: boolean; reason?: string }
    try { result = await deps.release(member.sessionId) } catch { skipped += 1; continue }
    if (result.ok) {
      deps.log?.('idle unload released ' + member.sessionId)
      return { unloaded: [member.sessionId], skipped }
    }
    deps.log?.('idle unload refused ' + member.sessionId)
    skipped += 1
  }
  return { unloaded: [], skipped }
}

export interface IdleWorkload {
  readonly sessionId: string
  readonly openTickets: number
  readonly pendingOutbox: number
  readonly pendingDecisions: number
  readonly executorBackgroundJobs: boolean
}

export interface IdleUnloadCollectDeps {
  readonly workloads: () => readonly IdleWorkload[]
  readonly sessionOf: (sessionId: string) => unknown
  readonly archived: (sessionId: string) => boolean
  readonly materializing: (sessionId: string) => boolean | undefined
  readonly seatQueues: (sessionId: string) => { readonly queued: number; readonly steered: number } | undefined
  readonly jobsService: unknown
  readonly castQueueService: unknown
  readonly goalsService: unknown
  readonly eventsOf: (agent: unknown) => { readonly length: number; at(index: number): unknown } | undefined
  readonly unsettled: (sessionId: string) => boolean | undefined
}

function readShellJobsQuiet(jobsService: unknown, sessionId: string): boolean | undefined {
  if (jobsService == null) return true
  const list = (jobsService as { list?: (caller: string) => readonly { owner?: string; status?: string }[] }).list
  if (typeof list !== 'function') return true
  try {
    return !(list.call(jobsService, sessionId) ?? []).some(job => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping'))
  } catch { return undefined }
}

function readCastQueued(castQueueService: unknown, sessionId: string): number | undefined {
  if (castQueueService == null) return 0
  const list = (castQueueService as { castQueue?: (filter: object) => { ok?: boolean; items?: unknown[] } }).castQueue
  if (typeof list !== 'function') return 0
  try {
    const out = list.call(castQueueService, { sessionId, state: 'queued', limit: 1 })
    if (out?.ok !== true || !Array.isArray(out.items)) return undefined
    return out.items.length
  } catch { return undefined }
}

function readGoalPhase(goalsService: unknown, agent: unknown): IdleGoalPhase {
  if (goalsService == null) return 'none'
  const get = (goalsService as { get?: (target: unknown) => { phase?: unknown } | undefined }).get
  if (typeof get !== 'function') return 'none'
  if (agent == null) return 'unknown'
  try {
    const view = get.call(goalsService, agent)
    if (view == null) return 'none'
    const phase = view.phase
    if (phase === 'active' || phase === 'paused' || phase === 'blocked' || phase === 'complete') return phase
    return 'unknown'
  } catch { return 'unknown' }
}

function readBusy(agent: unknown): boolean | undefined {
  if (agent == null || typeof agent !== 'object') return undefined
  try {
    const status = (agent as { status?: unknown }).status
    if (status === 'running') return true
    if (typeof status === 'string' && status !== '') return false
    return undefined
  } catch { return undefined }
}

/** Local member probes. A thrown reader fails the sweep closed (no release). */
export function collectIdleUnloadMembers(deps: IdleUnloadCollectDeps): IdleUnloadMember[] {
  return deps.workloads().map(row => {
    const agent = deps.sessionOf(row.sessionId)
    const loaded = agent != null
    return {
      sessionId: row.sessionId,
      role: 'member',
      loaded,
      archived: deps.archived(row.sessionId) === true,
      busy: loaded ? readBusy(agent) : undefined,
      idleSinceMs: loaded ? lastActivityMs(deps.eventsOf(agent)) : undefined,
      queues: loaded ? deps.seatQueues(row.sessionId) : undefined,
      castQueued: readCastQueued(deps.castQueueService, row.sessionId),
      shellJobsQuiet: loaded ? readShellJobsQuiet(deps.jobsService, row.sessionId) : undefined,
      executorBackgroundJobs: row.executorBackgroundJobs,
      materializing: deps.materializing(row.sessionId),
      openTickets: row.openTickets,
      pendingOutbox: row.pendingOutbox,
      pendingDecisions: row.pendingDecisions,
      unsettledTasks: deps.unsettled(row.sessionId),
      goalPhase: loaded ? readGoalPhase(deps.goalsService, agent) : 'unknown',
    }
  })
}
