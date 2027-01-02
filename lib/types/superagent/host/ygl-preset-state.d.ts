import type { McpServerState, TeamMcpServer } from './team-mcp.ts';
export type MarketYglUrlStatus = 'valid' | 'invalid';
export type TeamMarketYglPilotProblemCode = 'no-seat' | 'seat-fault' | 'catalog-unavailable' | 'server-unavailable' | 'status-unavailable';
export interface TeamMcpStatusSummary {
    readonly name: string;
    readonly state: McpServerState;
    readonly offered: number;
    readonly problem?: string;
    readonly faults?: readonly unknown[];
}
export interface MarketYglMountSummary {
    readonly urlStatus: MarketYglUrlStatus;
    readonly upstreamPrefix: string;
    readonly tokenConfigured: boolean;
    readonly registeredTools: readonly string[];
}
export interface MarketYglMountHandle {
    readonly registerTool: (name: string) => void;
    readonly unregisterTool: (name: string) => void;
    readonly dispose: () => void;
}
/** Record an active `superagent-ygl-market` plugin mount in this process; caller disposes on scope teardown. */
export declare function trackMarketYglMount(input: {
    readonly url: string;
    readonly upstreamPrefix: string;
    readonly tokenConfigured: boolean;
}): MarketYglMountHandle;
/** Snapshot of currently live `superagent-ygl-market` mounts in this host process (sorted, URL/secret-free). */
export declare function activeMarketYglMounts(): readonly MarketYglMountSummary[];
export interface HostPresetYglState {
    readonly mode: 'market' | 'local';
    readonly transport: 'streamable-http' | 'stdio';
    readonly urlConfigured: boolean;
    readonly urlStatus?: MarketYglUrlStatus;
    readonly upstreamPrefix?: string | null;
    readonly prefixValid?: boolean;
    readonly tokenConfigured?: boolean;
    readonly homeConfigured?: boolean;
    readonly activeMarketMounts: readonly MarketYglMountSummary[];
}
export type RouterEffectiveYglMode = 'market' | 'local' | 'unloaded' | 'non-router-preset' | 'unknown';
export interface TeamRouterYglState {
    readonly sessionId: string | null;
    readonly loaded: boolean;
    readonly preset: string | null;
    readonly effectiveYglMode: RouterEffectiveYglMode;
    readonly registeredYglTools: readonly string[];
    readonly allowedYglTools: readonly string[];
    readonly grantedMarketYglTools: readonly string[];
}
export interface TeamMarketYglPilotState {
    readonly server: string;
    readonly urlStatus: MarketYglUrlStatus;
    readonly prefix: string;
    readonly scope: string;
    readonly state: McpServerState;
    readonly offered: number;
    readonly problemCode?: TeamMarketYglPilotProblemCode;
}
export interface TeamYglStateRow {
    readonly teamId: string;
    readonly canvas: string | null;
    readonly router: TeamRouterYglState;
    readonly teamMarketYglPilot: TeamMarketYglPilotState | null;
}
export interface SuperagentYglStateView {
    readonly hostPreset: HostPresetYglState;
    readonly teams: readonly TeamYglStateRow[];
}
export interface TeamYglStateInput {
    readonly teamId: string;
    readonly canvas: string | null;
    readonly routerSessionId: string | null;
    readonly routerLoaded: boolean;
    readonly routerPreset: string | null;
    readonly routerRegisteredYglTools: readonly string[];
    readonly routerExtraTools: readonly string[];
    readonly teamMcpServers: readonly TeamMcpServer[];
    readonly teamMcpStatuses: readonly TeamMcpStatusSummary[];
}
/**
 * Build the read-only host-side ygl preset & router acceptance view exposed on `GET /__dsh_a2a/state`.
 */
export declare function buildSuperagentYglState(input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly activeMounts?: readonly MarketYglMountSummary[];
    readonly teams: readonly TeamYglStateInput[];
}): SuperagentYglStateView;
