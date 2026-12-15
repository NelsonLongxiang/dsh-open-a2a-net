/**
 * wm#474: read-only inspection view of how team presets and live routers reach ygl-trees
 * (local stdio vs market Streamable HTTP, plus per-team `settings.mcp` marketYgl pilot).
 *
 * Pure inspection only: never mutates state, never probes external endpoints, and never
 * exposes bearer tokens, URLs (hosts, ports, paths, queries, fragments), raw upstream
 * error strings, invalid env values, or host filesystem paths.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ygl-preset-state
 */
import { ROUTER_PRESET, YGL_READ_TOOLS, YGL_WORK_TOOLS } from './role-tools.ts'
import { MARKET_YGL_PREFIX, YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV, YGL_MCP_URL_ENV, marketYglProblem } from './ygl-home.ts'
import type { McpServerState, TeamMcpServer } from './team-mcp.ts'

const DEFAULT_MARKET_YGL_PREFIX = 'ygllc'
const YGL_READ_SET: ReadonlySet<string> = new Set(YGL_READ_TOOLS)
const YGL_WORK_SET: ReadonlySet<string> = new Set(YGL_WORK_TOOLS)

export type MarketYglUrlStatus = 'valid' | 'invalid'

export type TeamMarketYglPilotProblemCode =
  | 'no-seat'
  | 'seat-fault'
  | 'catalog-unavailable'
  | 'server-unavailable'
  | 'status-unavailable'

export interface TeamMcpStatusSummary {
  readonly name: string
  readonly state: McpServerState
  readonly offered: number
  readonly problem?: string
  readonly faults?: readonly unknown[]
}

function classifyUrlStatus(raw: string | undefined): MarketYglUrlStatus {
  if (typeof raw !== 'string' || raw.trim() === '') return 'invalid'
  return marketYglProblem(raw) === undefined ? 'valid' : 'invalid'
}

function classifyPilotProblem(status: TeamMcpStatusSummary | undefined): TeamMarketYglPilotProblemCode | undefined {
  if (status === undefined) return 'status-unavailable'
  if (status.state === 'ready') return undefined
  if (status.state === 'no-seat') return 'no-seat'
  if ((status.faults?.length ?? 0) > 0) return 'seat-fault'
  if (status.offered === 0) return 'catalog-unavailable'
  return 'server-unavailable'
}

export interface MarketYglMountSummary {
  readonly urlStatus: MarketYglUrlStatus
  readonly upstreamPrefix: string
  readonly tokenConfigured: boolean
  readonly registeredTools: readonly string[]
}

interface LiveMarketYglMount {
  readonly urlStatus: MarketYglUrlStatus
  readonly upstreamPrefix: string
  readonly tokenConfigured: boolean
  readonly tools: Set<string>
}

const activeMounts = new Set<LiveMarketYglMount>()

export interface MarketYglMountHandle {
  readonly registerTool: (name: string) => void
  readonly unregisterTool: (name: string) => void
  readonly dispose: () => void
}

/** Record an active `superagent-ygl-market` plugin mount in this process; caller disposes on scope teardown. */
export function trackMarketYglMount(input: {
  readonly url: string
  readonly upstreamPrefix: string
  readonly tokenConfigured: boolean
}): MarketYglMountHandle {
  const entry: LiveMarketYglMount = {
    urlStatus: classifyUrlStatus(input.url),
    upstreamPrefix: MARKET_YGL_PREFIX.test(input.upstreamPrefix) ? input.upstreamPrefix : DEFAULT_MARKET_YGL_PREFIX,
    tokenConfigured: input.tokenConfigured === true,
    tools: new Set<string>(),
  }
  activeMounts.add(entry)
  let disposed = false
  return {
    registerTool(name: string): void {
      if (!disposed && YGL_WORK_SET.has(name)) entry.tools.add(name)
    },
    unregisterTool(name: string): void {
      entry.tools.delete(name)
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      entry.tools.clear()
      activeMounts.delete(entry)
    },
  }
}

/** Snapshot of currently live `superagent-ygl-market` mounts in this host process (sorted, URL/secret-free). */
export function activeMarketYglMounts(): readonly MarketYglMountSummary[] {
  return [...activeMounts].map(entry => ({
    urlStatus: entry.urlStatus,
    upstreamPrefix: entry.upstreamPrefix,
    tokenConfigured: entry.tokenConfigured,
    registeredTools: [...entry.tools].sort(),
  }))
}

export interface HostPresetYglState {
  readonly mode: 'market' | 'local'
  readonly transport: 'streamable-http' | 'stdio'
  readonly urlConfigured: boolean
  readonly urlStatus?: MarketYglUrlStatus
  readonly upstreamPrefix?: string | null
  readonly prefixValid?: boolean
  readonly tokenConfigured?: boolean
  readonly homeConfigured?: boolean
  readonly activeMarketMounts: readonly MarketYglMountSummary[]
}

export type RouterEffectiveYglMode = 'market' | 'local' | 'unloaded' | 'non-router-preset' | 'unknown'

export interface TeamRouterYglState {
  readonly sessionId: string | null
  readonly loaded: boolean
  readonly preset: string | null
  readonly effectiveYglMode: RouterEffectiveYglMode
  readonly registeredYglTools: readonly string[]
  readonly allowedYglTools: readonly string[]
  readonly grantedMarketYglTools: readonly string[]
}

export interface TeamMarketYglPilotState {
  readonly server: string
  readonly urlStatus: MarketYglUrlStatus
  readonly prefix: string
  readonly scope: string
  readonly state: McpServerState
  readonly offered: number
  readonly problemCode?: TeamMarketYglPilotProblemCode
}

export interface TeamYglStateRow {
  readonly teamId: string
  readonly canvas: string | null
  readonly router: TeamRouterYglState
  readonly teamMarketYglPilot: TeamMarketYglPilotState | null
}

export interface SuperagentYglStateView {
  readonly hostPreset: HostPresetYglState
  readonly teams: readonly TeamYglStateRow[]
}

export interface TeamYglStateInput {
  readonly teamId: string
  readonly canvas: string | null
  readonly routerSessionId: string | null
  readonly routerLoaded: boolean
  readonly routerPreset: string | null
  readonly routerRegisteredYglTools: readonly string[]
  readonly routerExtraTools: readonly string[]
  readonly teamMcpServers: readonly TeamMcpServer[]
  readonly teamMcpStatuses: readonly TeamMcpStatusSummary[]
}

/**
 * Build the read-only host-side ygl preset & router acceptance view exposed on `GET /__dsh_a2a/state`.
 */
export function buildSuperagentYglState(input: {
  readonly env?: NodeJS.ProcessEnv
  readonly activeMounts?: readonly MarketYglMountSummary[]
  readonly teams: readonly TeamYglStateInput[]
}): SuperagentYglStateView {
  const env = input.env ?? process.env
  const rawUrl = (env[YGL_MCP_URL_ENV] ?? '').trim()
  const isMarket = rawUrl !== ''
  const activeMarketMounts = [...(input.activeMounts ?? activeMarketYglMounts())]

  let hostPreset: HostPresetYglState
  if (isMarket) {
    const urlStatus = classifyUrlStatus(rawUrl)
    const rawPrefix = (env[YGL_MCP_PREFIX_ENV] ?? '').trim()
    const effectivePrefix = rawPrefix === '' ? DEFAULT_MARKET_YGL_PREFIX : rawPrefix
    const prefixValid = MARKET_YGL_PREFIX.test(effectivePrefix)
    hostPreset = {
      mode: 'market',
      transport: 'streamable-http',
      urlConfigured: true,
      urlStatus,
      upstreamPrefix: prefixValid ? effectivePrefix : null,
      prefixValid,
      tokenConfigured: (env[YGL_MCP_TOKEN_ENV] ?? '').trim() !== '',
      activeMarketMounts,
    }
  } else {
    hostPreset = {
      mode: 'local',
      transport: 'stdio',
      urlConfigured: false,
      homeConfigured: (env.SUPERAGENT_YGL_HOME ?? '').trim() !== '',
      activeMarketMounts,
    }
  }

  const teams: TeamYglStateRow[] = input.teams.map(team => {
    const pilotServer = team.teamMcpServers.find(s => s.marketYgl !== undefined)
    const pilotStatus = pilotServer === undefined ? undefined : team.teamMcpStatuses.find(s => s.name === pilotServer.name)
    const problemCode = pilotServer === undefined || pilotServer.marketYgl === undefined ? undefined : classifyPilotProblem(pilotStatus)
    const teamMarketYglPilot: TeamMarketYglPilotState | null = pilotServer === undefined || pilotServer.marketYgl === undefined
      ? null
      : {
          server: pilotServer.name,
          urlStatus: classifyUrlStatus(pilotServer.url),
          prefix: pilotServer.marketYgl.prefix,
          scope: pilotServer.marketYgl.scope,
          state: pilotStatus?.state ?? 'unavailable',
          offered: pilotStatus?.offered ?? 0,
          ...(problemCode !== undefined ? { problemCode } : {}),
        }

    const registeredYglTools = [...new Set(team.routerRegisteredYglTools.filter(t => YGL_WORK_SET.has(t)))].sort()
    const allowedYglTools = registeredYglTools.filter(t => YGL_READ_SET.has(t))
    const pilotPrefix = pilotServer !== undefined && pilotServer.marketYgl !== undefined
      ? `team__${pilotServer.name}__${pilotServer.marketYgl.prefix}__`
      : undefined
    const grantedMarketYglTools = pilotPrefix === undefined
      ? []
      : [...new Set(team.routerExtraTools.filter(t => t.startsWith(pilotPrefix)))].sort()

    let effectiveYglMode: RouterEffectiveYglMode
    if (team.routerSessionId === null || !team.routerLoaded) {
      effectiveYglMode = 'unloaded'
    } else if (team.routerPreset === null) {
      effectiveYglMode = 'unknown'
    } else if (team.routerPreset !== ROUTER_PRESET) {
      effectiveYglMode = 'non-router-preset'
    } else {
      effectiveYglMode = hostPreset.mode
    }

    return {
      teamId: team.teamId,
      canvas: team.canvas,
      router: {
        sessionId: team.routerSessionId,
        loaded: team.routerLoaded,
        preset: team.routerPreset,
        effectiveYglMode,
        registeredYglTools,
        allowedYglTools,
        grantedMarketYglTools,
      },
      teamMarketYglPilot,
    }
  })

  return { hostPreset, teams }
}
