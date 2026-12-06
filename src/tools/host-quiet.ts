/**
 * `a2a_host_quiet` (gh#1048): member-readable, read-only host quietness check for pre-switch / pre-upgrade "three-zero"
 * verification (running sessions, queued work, in-flight routes).
 *
 * Strictly allowlisted output: `{ at, sessions, running, queued, inFlight }`.
 * - Accessible to non-observer team members (and observers / joined sessions via the standard join gate); unjoined
 *   non-member sessions are refused.
 * - Exposes only local counts and short 8-char session id prefixes (`id8`) of running sessions — never tokens, config,
 *   message text, peer URLs, or another team's session content.
 * - Pure read-only: changes no write path and carries no peer-originated content.
 * @module @nelsonlongxiang/dsh-open-a2a-net/tools/host-quiet
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { QueueRow } from '../queue-guard.ts'
import { readSeatStatus, seatState } from '../user-sessions.ts'

export const HOST_QUIET_FIELDS = ['at', 'sessions', 'running', 'queued', 'inFlight'] as const

export interface HostQuietSnapshot {
  readonly at: string
  readonly sessions: number
  readonly running: string[]
  readonly queued: number
  readonly inFlight: number
}

/** Minimal agent surface read by {@link buildHostQuietSnapshot}. */
export interface HostQuietAgent {
  readonly id: unknown
  readonly status?: unknown
  readonly inbox?: unknown
}

export interface HostQuietSnapshotInput {
  readonly liveRoots: ReadonlyMap<string, HostQuietAgent>
  readonly sessionNodes?: ReadonlyMap<string, HostQuietAgent>
  readonly isArchived?: (id: string) => boolean
  readonly id8: (id: string) => string
  readonly sessionTeamOf: (agent: HostQuietAgent) => string
  readonly ledgerRows: () => readonly QueueRow[]
  readonly inFlightCount: () => number
  readonly extraQueued?: () => number
  readonly now?: () => Date
}

function isHostQueuedRow(row: QueueRow): boolean {
  return row.status === 'pending'
    && row.receiptExpected !== false
    && row.answeredAt === undefined
    && row.acknowledgedAt === undefined
    && (row.direction === 'inbound' || row.peer === 'local')
}

/**
 * Project the host's live sessions, queued work and in-flight routes into the strictly allowlisted quiet-check shape.
 * Never copies or forwards arbitrary properties from agents, ledger rows, config, or team state.
 */
export function buildHostQuietSnapshot(input: HostQuietSnapshotInput): HostQuietSnapshot {
  const agents = new Map<string, HostQuietAgent>()
  for (const [id, agent] of input.liveRoots.entries()) {
    if (input.isArchived?.(id) !== true) agents.set(id, agent)
  }
  if (input.sessionNodes !== undefined) {
    for (const [id, agent] of input.sessionNodes.entries()) {
      if (!agents.has(id) && input.isArchived?.(id) !== true) agents.set(id, agent)
    }
  }

  const running: string[] = []
  const pendingRows = input.ledgerRows().filter(isHostQueuedRow)
  const matchedRows = new Set<number>()
  let queued = 0

  for (const [id, agent] of agents.entries()) {
    if (readSeatStatus(agent) === 'running') running.push(input.id8(id))
    const team = input.sessionTeamOf(agent)
    let sessionLedgerQueued = 0
    for (let i = 0; i < pendingRows.length; i += 1) {
      const row = pendingRows[i]!
      if (row.team === team || row.deliveredTo === team) {
        sessionLedgerQueued += 1
        matchedRows.add(i)
      }
    }
    const inboxQueued = seatState(agent).queued ?? 0
    queued += Math.max(sessionLedgerQueued, inboxQueued)
  }

  for (let i = 0; i < pendingRows.length; i += 1) {
    if (!matchedRows.has(i)) queued += 1
  }

  const extra = input.extraQueued?.() ?? 0
  if (typeof extra === 'number' && Number.isFinite(extra) && extra > 0) queued += Math.trunc(extra)

  running.sort()
  const rawInFlight = input.inFlightCount()
  const inFlight = typeof rawInFlight === 'number' && Number.isFinite(rawInFlight) && rawInFlight > 0 ? Math.trunc(rawInFlight) : 0

  return {
    at: (input.now?.() ?? new Date()).toISOString(),
    sessions: agents.size,
    running,
    queued,
    inFlight,
  }
}

export interface HostQuietDeps extends HostQuietSnapshotInput {
  readonly ctx: Context
  /** True when the calling session is a local superagent team member (non-observer or observer). */
  readonly isTeamMember?: (sessionId: string) => boolean
  readonly a2aJoinGateRefusal: (exec: { agent?: { id: unknown } } | undefined) => void
}

export function registerHostQuiet(d: HostQuietDeps): void {
  d.ctx.tools.register(defineTool({
    name: 'a2a_host_quiet',
    description:
      'Read-only host quietness check for team members (including non-observer members): returns strictly '
      + '{at, sessions, running, queued, inFlight} — ISO timestamp, count of live unarchived sessions on this host, '
      + 'short id prefixes of currently running sessions, total queued tasks/messages, and count of in-flight A2A routes. '
      + 'Exposes no tokens, config, message bodies, or other teams\' session contents, and changes no write path.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          at: { type: 'string', required: true },
          sessions: { type: 'number', required: true },
          running: { type: 'array', required: true, items: { type: 'string' } },
          queued: { type: 'number', required: true },
          inFlight: { type: 'number', required: true },
        },
      },
      render: (_args: unknown, value: HostQuietSnapshot) => [{
        type: 'text',
        text: `Host quiet (${value.at}): sessions=${String(value.sessions)}, running=${value.running.length === 0 ? 'none' : value.running.join(', ')}, queued=${String(value.queued)}, inFlight=${String(value.inFlight)}`,
      }],
    },
    presentCall: () => ({ card: 'generic', title: 'A2A host quiet status', kind: 'read', rawInput: null }),
    execute: async (_args: Record<string, never>, exec?: { agent?: { id: unknown } }): Promise<HostQuietSnapshot> => {
      const callerId = exec?.agent === undefined ? undefined : String(exec.agent.id)
      if (callerId === undefined || d.isTeamMember?.(callerId) !== true) {
        d.a2aJoinGateRefusal(exec)
      }
      return buildHostQuietSnapshot(d)
    },
  } as never))
}
