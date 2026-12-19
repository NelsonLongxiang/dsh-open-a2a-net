/**
 * The action-plane model tools (gh#77 B3-W): team_join / team_leave /
 * exposure / report / route-shell moved verbatim out of apply() in
 * src/index.ts. Registration order is preserved by the caller invoking each
 * registrar at the original tool position; routeTrunk stays in index.ts (the
 * quick-dispatch control route shares it) and arrives as a dep, and so do
 * recordTeamAudit and a2aJoinGateRefusal (other faces use them). renderRoute
 * moved with the route shell because only it renders there.
 * @module src/tools/act
 */
import { createHash } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Config } from '../index.ts'
import type { A2aRouteResult } from '../types.ts'
import { LOCAL_ROUTE, peerContentMeta } from '../node-self.ts'
import type { ExposureStore } from '../exposure-store.ts'
import type { JoinedSessions } from '../joined-store.ts'
import type { DescriptionAlias } from '../superagent/host/tool-manifest.ts'

// JsonValue is declared locally instead of imported (same reason as
// src/index.ts / src/tools/info.ts: the d.ts re-export chain noted there).
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** Model-facing text for one route result. */
function renderRoute(_args: unknown, value: Record<string, JsonValue>): { type: 'text'; text: string }[] {
  const result = value as unknown as A2aRouteResult
  const next = !result.ok && typeof result.next === 'string' && result.next.trim() !== '' ? `\nNext: ${result.next.trim()}` : ''
  const text = result.ok
    ? [
      `Team ${result.team} replied (task ${result.task_id}, status ${result.task_status}, context ${result.context_id}):`,
      result.reply,
    ].join('\n')
    : `A2A route failed${result.code === undefined ? '' : ` (code ${String(result.code)})`}: ${result.error}${next}`
  return [{ type: 'text', text }]
}

/** Everything the action-plane tools capture from apply(). */
export interface ActToolsDeps {
  readonly ctx: Context
  readonly config: Config
  readonly logger: ReturnType<Context['logger']>
  readonly sessionNodes: Map<string, Agent>
  readonly joinedSessions: JoinedSessions
  readonly exposureStore: ExposureStore
  readonly reportRing: { at: number; level: 'info' | 'warning' | 'error'; message: string; session: string; task?: string }[]
  readonly recordTeamAudit: (action: 'join' | 'leave' | 'archive-prune' | 'agent-less', team: string, id: string, ok: boolean, reason?: string) => void
  readonly a2aJoinGateRefusal: (exec: { agent?: { id: unknown } } | undefined) => void
  readonly id8: (id: string) => string
  readonly routeTrunk: (args: { team: string; message: string; context_id?: string; async?: boolean; handoff_task_id?: string }, agent: Agent | undefined, signal: AbortSignal, hostCaller?: string) => Promise<Record<string, JsonValue>>
  readonly alias?: DescriptionAlias
  readonly now?: () => number
}

/** #990: a2a_report rate-limit window (30s), loop-breaker window (10m), dedup cap (512), and separate loop-cooldown cap (2048, 按最近写入淘汰 / write-order eviction). */
export const REPORT_RATE_WINDOW_MS = 30_000
export const REPORT_LOOP_WINDOW_MS = 600_000
export const REPORT_DEDUP_MAX = 512
export const REPORT_LOOP_COOLDOWN_MAX = 2048

/** Refresh insertion order on write so eviction drops the least-recently-written entry first (按最近写入淘汰). */
function setBoundedReportMap<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value!)
}

function pruneReportDedup(
  reportLoopRing: Map<string, number[]>,
  reportLastAt: Map<string, number>,
  reportLoopCooldown: Map<string, number>,
  now: number,
): void {
  for (const [key, stamps] of reportLoopRing) {
    if (stamps.length === 0 || stamps.every(at => now - at >= REPORT_LOOP_WINDOW_MS)) {
      reportLoopRing.delete(key)
    }
  }
  while (reportLoopRing.size > REPORT_DEDUP_MAX) {
    reportLoopRing.delete(reportLoopRing.keys().next().value!)
  }
  for (const [key, at] of reportLastAt) {
    if (now - at >= REPORT_RATE_WINDOW_MS) {
      reportLastAt.delete(key)
    }
  }
  while (reportLastAt.size > REPORT_DEDUP_MAX) {
    reportLastAt.delete(reportLastAt.keys().next().value!)
  }
  for (const [key, since] of reportLoopCooldown) {
    if (now - since >= REPORT_LOOP_WINDOW_MS) {
      reportLoopCooldown.delete(key)
    }
  }
  while (reportLoopCooldown.size > REPORT_LOOP_COOLDOWN_MAX) {
    reportLoopCooldown.delete(reportLoopCooldown.keys().next().value!)
  }
}

/**
 * Build the five registrars. Invoke each at the tool's original registration
 * position — the registry order the model sees must not change.
 */
export function createActTools(deps: ActToolsDeps) {
  const {
    ctx, config, logger, sessionNodes, joinedSessions,
    exposureStore, reportRing, recordTeamAudit,
    a2aJoinGateRefusal, id8, routeTrunk,
  } = deps
  const alias: DescriptionAlias = deps.alias ?? ((_id, full) => full)
  const clock: () => number = deps.now ?? Date.now
  const reportLastAt = new Map<string, number>()
  /** Fix ④ loop circuit-breaker: session+text-hash → accepted-report timestamps (10min window). */
  const reportLoopRing = new Map<string, number[]>()
  /** #990: separate tripped-breaker cooldown table (capacity 2048, original window start timestamp) so evicting reportLoopRing/reportLastAt cannot bypass the 3-in-10m cap. */
  const reportLoopCooldown = new Map<string, number>()

  // A team is a canvas team, composed by the owner on the board or by the team builder's blueprints (roster teams are removed).

  function registerExposure(): void {
    ctx.tools.register(defineTool({
      name: 'a2a_exposure',
      description: alias(
        'a2a_exposure',
        '#19 exposure tiers: set THIS session\'s network visibility. \'linked\' (the default '
        + 'floor) — visible to linked callers per the card-face link gate; \'fleet\' — a voluntary '
        + 'opt-UP making the session\'s team visible to any fleet peer. Members may raise and lower '
        + 'their own tier freely; nothing exists below linked (no private tier in v1), and group '
        + 'visibility always derives from the strictest member (no group knobs). Requires the '
        + 'session to be joined to the network.',
      ),
      parameters: {
        tier: { type: 'string', enum: ['linked', 'fleet'], required: true, description: 'The exposure tier to set for this session.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            id: { type: 'string' },
            tier: { type: 'string' },
            error: { type: 'string', description: 'Refusal reason when ok is false (not joined, or no agent context).' },
            next: { type: 'string', description: 'One actionable next step when ok is false (#282).' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.ok === true
            ? `Session ${String(value.id)} exposure tier set to ${String(value.tier)}`
            : `Exposure refused: ${String(value.error)}${typeof value.next === 'string' && value.next.trim() !== '' ? `\nNext: ${value.next.trim()}` : ''}`,
        }],
      },
      presentCall: () => ({ card: 'generic', title: 'A2A exposure tier', kind: 'other', rawInput: null }),
      execute: async (args, exec): Promise<{ ok: boolean; id?: string; tier?: string; error?: string; next?: string }> => {
        const agent = exec.agent
        if (agent === undefined) {
          return {
            ok: false,
            error: 'no agent context — the exposure tier is a per-session fact; call from a session',
            next: 'call a2a_exposure from inside a joined session rather than a host-level context',
          }
        }
        const id = String(agent.id)
        if (!joinedSessions.has(id)) {
          return {
            ok: false,
            error: 'session is not joined to the A2A network — join first (the sidebar control or the host join route)',
            next: 'join this session via the A2A sidebar control or POST /__dsh_a2a/join, then retry a2a_exposure',
          }
        }
        const tier = args.tier === 'fleet' ? 'fleet' : 'linked'
        exposureStore.setTier(id, tier)
        logger.info(`a2a: ${id8(id)} exposure tier -> ${tier}`)
        return { ok: true, id, tier }
      },
    }))
  }

  function registerReport(): void {
    ctx.tools.register(defineTool({
      name: 'a2a_report',
      description: alias(
        'a2a_report',
        'Report a task or status to this host\'s A2A network — the ONE ingress a session WITHOUT network '
        + 'membership may use (deliberately exempt from the join gate: one-way reporting grants no presence, '
        + 'no discovery, no routing rights; the report lands in the state face\'s reports ring for '
        + 'supervision to read and act on, e.g. adopt or re-join the reporter). Use when you are off the '
        + 'mesh and need to say so. Rate limited to one report per 30s per session; messages cap at 4000 chars.',
      ),
      parameters: {
        message: { type: 'string', required: true, description: 'The report text (≤4000 chars).' },
        level: { type: 'string', enum: ['info', 'warning', 'error'], description: 'Severity; error also warns the host log.' },
        task: { type: 'string', description: 'Optional task reference (id/link).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reportId: { type: 'string' },
            error: { type: 'string', description: 'Refusal reason when ok is false (empty message, over-cap, or rate limited).' },
            next: { type: 'string', description: 'One actionable next step when ok is false (#282).' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.ok === true
            ? `Report registered (${String(value.reportId)})`
            : `Report refused: ${String(value.error)}${typeof value.next === 'string' && value.next.trim() !== '' ? `\nNext: ${value.next.trim()}` : ''}`,
        }],
      },
      presentCall: () => ({ card: 'generic', title: 'A2A report', kind: 'other', rawInput: null }),
      execute: async (args, exec): Promise<{ ok: boolean; reportId?: string; error?: string; next?: string }> => {
        // Deliberately NO a2aJoinGateRefusal: reporting is the one thing an
        // unjoined session may do — that is the tool's entire purpose.
        const message = String(args.message ?? '').trim()
        if (message === '') return { ok: false, error: 'message is required', next: 'pass a non-empty message (≤4000 chars) describing the status or task to report' }
        if (message.length > 4000) return { ok: false, error: 'message exceeds the 4000-char cap', next: 'shorten message to at most 4000 characters and retry a2a_report' }
        const session = exec?.agent !== undefined ? String(exec.agent.id) : 'host'
        const now = clock()
        const last = reportLastAt.get(session)
        if (last !== undefined && now - last < REPORT_RATE_WINDOW_MS) return { ok: false, error: 'rate limited: one report per 30s per session', next: 'wait at least 30 seconds before sending the next a2a_report from this session' }
        // Fix ④ (loop circuit-breaker, d44efa9f pattern): the SAME session
        // reporting the SAME text ≥3 times inside a 10-minute window is a
        // loop, not a situation — refuse with a named reason and audit the
        // ring (the first copies go through; the bounded ring self-expires).
        const loopKey = `${session}:${createHash('sha256').update(message).digest('hex').slice(0, 16)}`
        const cooldownSince = reportLoopCooldown.get(loopKey)
        if (cooldownSince !== undefined && now - cooldownSince < REPORT_LOOP_WINDOW_MS) {
          // Keep the original window-start timestamp (never slide forward on refusal) while refreshing position so burst churn cannot evict an active cooldown.
          setBoundedReportMap(reportLoopCooldown, loopKey, cooldownSince, REPORT_LOOP_COOLDOWN_MAX)
          recordTeamAudit('agent-less', 'a2a_report', session, false, 'loop detected: 3 identical reports in 10min')
          return {
            ok: false,
            error: '循环检测：同会话同文 10 分钟内已上报 3 次，本 report 熔断拒绝。若确需再报请变更内容或等窗口滑出',
            next: 'update the report message with new progress or wait for the 10-minute deduplication window to expire before retrying',
          }
        }
        if (cooldownSince !== undefined) reportLoopCooldown.delete(loopKey)
        const loopWindow = (reportLoopRing.get(loopKey) ?? []).filter(at => now - at < REPORT_LOOP_WINDOW_MS)
        if (loopWindow.length >= 3) {
          const originalStart = loopWindow[0]!
          // Keep the original timestamps (do not extend the 10m window) while refreshing position in both ring and separate cooldown table.
          setBoundedReportMap(reportLoopRing, loopKey, loopWindow, REPORT_DEDUP_MAX)
          setBoundedReportMap(reportLoopCooldown, loopKey, originalStart, REPORT_LOOP_COOLDOWN_MAX)
          recordTeamAudit('agent-less', 'a2a_report', session, false, 'loop detected: 3 identical reports in 10min')
          return {
            ok: false,
            error: '循环检测：同会话同文 10 分钟内已上报 3 次，本 report 熔断拒绝。若确需再报请变更内容或等窗口滑出',
            next: 'update the report message with new progress or wait for the 10-minute deduplication window to expire before retrying',
          }
        }
        loopWindow.push(now)
        // #990: sweep expired entries before inserting so active windows are never evicted ahead of stale keys.
        pruneReportDedup(reportLoopRing, reportLastAt, reportLoopCooldown, now)
        setBoundedReportMap(reportLoopRing, loopKey, loopWindow, REPORT_DEDUP_MAX)
        if (loopWindow.length >= 3) {
          // Arm the separate cooldown table immediately on the 3rd accepted copy using the 1st copy's original start timestamp.
          setBoundedReportMap(reportLoopCooldown, loopKey, loopWindow[0]!, REPORT_LOOP_COOLDOWN_MAX)
        }
        setBoundedReportMap(reportLastAt, session, now, REPORT_DEDUP_MAX)
        const level = args.level === 'error' || args.level === 'warning' ? args.level : 'info'
        const reportId = `report-${Math.random().toString(16).slice(2, 10)}`
        reportRing.push({
          at: now,
          level,
          message: message.slice(0, 4000),
          session,
          ...(typeof args.task === 'string' && args.task.trim() !== '' ? { task: args.task.trim() } : {}),
        })
        if (reportRing.length > 64) reportRing.splice(0, reportRing.length - 64)
        if (level === 'error') logger.warn(`a2a report (${id8(session)}): ${message.slice(0, 200)}`)
        return { ok: true, reportId }
      },
    }))
  }

  function registerRoute(): void {
    ctx.tools.register(defineTool({
      name: 'a2a_route',
      description: alias(
        'a2a_route',
        'Route a message to a remote A2A team on the peer network and await its reply. '
        + 'Pick the team with a2a_teams first. Team names also resolve through peers\' signed zone '
        + 'delegation records (zone-relative, at most 5 hops). Reuse context_id from a previous reply '
        + 'to continue that conversation. The call blocks until the remote team responds, which may take minutes — '
        + 'pass async for long-running tasks: delivery returns immediately and the target routes a receipt '
        + '(message starting "[A2A receipt] task <task_id> <outcome summary>") back to your team.',
      ),
      parameters: {
        team: { type: 'string', required: true, description: 'Target team name, from a2a_teams.' },
        message: { type: 'string', required: true, description: 'The request text to send. For long verdict-style payloads, split into parts and label each "1/N", "2/N"… so the receiver can reassemble.' },
        context_id: { type: 'string', description: 'Context id from a previous a2a_route reply, to continue that conversation.' },
        async: { type: 'boolean', description: 'Fire-and-forget: deliver and return immediately (delivered:true + task_id) without waiting for the target\'s reply. The target answers by routing a receipt — a message starting "[A2A receipt] task <task_id> <outcome summary>" — back to your team (visible in a2a_status activity), or follow up with the context_id. Prefer async for long-running tasks (minutes to hours).' },
        handoff_task_id: { type: 'string', description: 'Explicit canvas task handoff (#125 P2a/P2b): transfer an active pending canvas task you currently hold to another current same-host or cross-host member of the same canvas team. Always delivers asynchronously with the original caller\'s receipt hint and auto-receipt armed so the delegated member becomes the sole authorized settler (up to 4 hops, acyclic).' },
      },
      output: {
        // gh#198: the host's own verdict on whether this result came from outside this host, persisted on tool/result.
        presentationMeta: peerContentMeta('a2a_route'),
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        render: renderRoute,
      },
      timeoutMs: config.routeTimeoutMs,
      presentCall: args => ({ card: 'generic', title: `A2A route → ${args.team}`, kind: 'other', rawInput: args }),
      execute: async (args: { team: string; message: string; context_id?: string; async?: boolean; handoff_task_id?: string }, exec): Promise<Record<string, JsonValue>> => {
        // Owner ruling (tool-layer interception): the PROCESS face (bare
        // zone === config.team) keeps its host-level EXEMPTION on the network
        // admission layer — receipts, quick dispatch and host-side routing
        // still target it internally — but a MODEL TOOL call must not address
        // it: the machine's own mailbox is not a member face, and letting a
        // session route there would turn the host entrance into a group-free
        // hop. Host-face entry (agent-less control routes, receipt ladders)
        // never passes through this tool and stays untouched.
        const requestedTeam = String(args.team ?? '').trim()
        if (exec.agent !== undefined && requestedTeam === config.team) {
          return {
            peer_content: false,
            ok: false,
            error: `the process face "${config.team}" is the host's own mailbox — model tools must target a member face. Route to a session team handle ("${config.team}/<id8>" from a2a_teams) or a canvas team; receipts and quick dispatch reach the host face on their own paths.`,
            code: -32000,
            next: `call a2a_teams and route to a member handle ("${config.team}/<id8>") or canvas team instead of "${config.team}"`,
          }
        }
        // gh#198: the host's own flag, written last so a peer's reply fields cannot set it — a result
        // routeTrunk built on this host alone carries the LOCAL_ROUTE symbol; everything else reached a peer.
        const { [LOCAL_ROUTE]: local, ...result } = await routeTrunk(args, exec.agent, exec.signal) as Record<string, JsonValue> & { [LOCAL_ROUTE]?: true }
        return { ...result, peer_content: local !== true }
      },
    }))
  }

  return {
    registerExposure,
    registerReport,
    registerRoute,
    reportDedupStats: (): { readonly loopEntries: number; readonly lastAtEntries: number; readonly cooldownEntries: number } => ({
      loopEntries: reportLoopRing.size,
      lastAtEntries: reportLastAt.size,
      cooldownEntries: reportLoopCooldown.size,
    }),
    hasReportDedupEntry: (session: string, message: string): { readonly inLoopRing: boolean; readonly inLastAt: boolean; readonly inCooldown: boolean } => {
      const loopKey = `${session}:${createHash('sha256').update(message.trim()).digest('hex').slice(0, 16)}`
      return {
        inLoopRing: reportLoopRing.has(loopKey),
        inLastAt: reportLastAt.has(session),
        inCooldown: reportLoopCooldown.has(loopKey),
      }
    },
  }
}
