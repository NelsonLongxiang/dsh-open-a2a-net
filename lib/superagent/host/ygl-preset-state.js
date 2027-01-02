/**
 * wm#474: read-only inspection view of how team presets and live routers reach ygl-trees
 * (local stdio vs market Streamable HTTP, plus per-team `settings.mcp` marketYgl pilot).
 *
 * Pure inspection only: never mutates state, never probes external endpoints, and never
 * exposes bearer tokens, URLs (hosts, ports, paths, queries, fragments), raw upstream
 * error strings, invalid env values, or host filesystem paths.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ygl-preset-state
 */
import { ROUTER_PRESET, YGL_READ_TOOLS, YGL_WORK_TOOLS } from "./role-tools.js";
import { MARKET_YGL_PREFIX, YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV, YGL_MCP_URL_ENV, marketYglProblem } from "./ygl-home.js";
const DEFAULT_MARKET_YGL_PREFIX = 'ygllc';
const YGL_READ_SET = new Set(YGL_READ_TOOLS);
const YGL_WORK_SET = new Set(YGL_WORK_TOOLS);
function classifyUrlStatus(raw) {
    if (typeof raw !== 'string' || raw.trim() === '')
        return 'invalid';
    return marketYglProblem(raw) === undefined ? 'valid' : 'invalid';
}
function classifyPilotProblem(status) {
    if (status === undefined)
        return 'status-unavailable';
    if (status.state === 'ready')
        return undefined;
    if (status.state === 'no-seat')
        return 'no-seat';
    if ((status.faults?.length ?? 0) > 0)
        return 'seat-fault';
    if (status.offered === 0)
        return 'catalog-unavailable';
    return 'server-unavailable';
}
const activeMounts = new Set();
/** Record an active `superagent-ygl-market` plugin mount in this process; caller disposes on scope teardown. */
export function trackMarketYglMount(input) {
    const entry = {
        urlStatus: classifyUrlStatus(input.url),
        upstreamPrefix: MARKET_YGL_PREFIX.test(input.upstreamPrefix) ? input.upstreamPrefix : DEFAULT_MARKET_YGL_PREFIX,
        tokenConfigured: input.tokenConfigured === true,
        tools: new Set(),
    };
    activeMounts.add(entry);
    let disposed = false;
    return {
        registerTool(name) {
            if (!disposed && YGL_WORK_SET.has(name))
                entry.tools.add(name);
        },
        unregisterTool(name) {
            entry.tools.delete(name);
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            entry.tools.clear();
            activeMounts.delete(entry);
        },
    };
}
/** Snapshot of currently live `superagent-ygl-market` mounts in this host process (sorted, URL/secret-free). */
export function activeMarketYglMounts() {
    return [...activeMounts].map(entry => ({
        urlStatus: entry.urlStatus,
        upstreamPrefix: entry.upstreamPrefix,
        tokenConfigured: entry.tokenConfigured,
        registeredTools: [...entry.tools].sort(),
    }));
}
/**
 * Build the read-only host-side ygl preset & router acceptance view exposed on `GET /__dsh_a2a/state`.
 */
export function buildSuperagentYglState(input) {
    const env = input.env ?? process.env;
    const rawUrl = (env[YGL_MCP_URL_ENV] ?? '').trim();
    const isMarket = rawUrl !== '';
    const activeMarketMounts = [...(input.activeMounts ?? activeMarketYglMounts())];
    let hostPreset;
    if (isMarket) {
        const urlStatus = classifyUrlStatus(rawUrl);
        const rawPrefix = (env[YGL_MCP_PREFIX_ENV] ?? '').trim();
        const effectivePrefix = rawPrefix === '' ? DEFAULT_MARKET_YGL_PREFIX : rawPrefix;
        const prefixValid = MARKET_YGL_PREFIX.test(effectivePrefix);
        hostPreset = {
            mode: 'market',
            transport: 'streamable-http',
            urlConfigured: true,
            urlStatus,
            upstreamPrefix: prefixValid ? effectivePrefix : null,
            prefixValid,
            tokenConfigured: (env[YGL_MCP_TOKEN_ENV] ?? '').trim() !== '',
            activeMarketMounts,
        };
    }
    else {
        hostPreset = {
            mode: 'local',
            transport: 'stdio',
            urlConfigured: false,
            homeConfigured: (env.SUPERAGENT_YGL_HOME ?? '').trim() !== '',
            activeMarketMounts,
        };
    }
    const teams = input.teams.map(team => {
        const pilotServer = team.teamMcpServers.find(s => s.marketYgl !== undefined);
        const pilotStatus = pilotServer === undefined ? undefined : team.teamMcpStatuses.find(s => s.name === pilotServer.name);
        const problemCode = pilotServer === undefined || pilotServer.marketYgl === undefined ? undefined : classifyPilotProblem(pilotStatus);
        const teamMarketYglPilot = pilotServer === undefined || pilotServer.marketYgl === undefined
            ? null
            : {
                server: pilotServer.name,
                urlStatus: classifyUrlStatus(pilotServer.url),
                prefix: pilotServer.marketYgl.prefix,
                scope: pilotServer.marketYgl.scope,
                state: pilotStatus?.state ?? 'unavailable',
                offered: pilotStatus?.offered ?? 0,
                ...(problemCode !== undefined ? { problemCode } : {}),
            };
        const registeredYglTools = [...new Set(team.routerRegisteredYglTools.filter(t => YGL_WORK_SET.has(t)))].sort();
        const allowedYglTools = registeredYglTools.filter(t => YGL_READ_SET.has(t));
        const pilotPrefix = pilotServer !== undefined && pilotServer.marketYgl !== undefined
            ? `team__${pilotServer.name}__${pilotServer.marketYgl.prefix}__`
            : undefined;
        const grantedMarketYglTools = pilotPrefix === undefined
            ? []
            : [...new Set(team.routerExtraTools.filter(t => t.startsWith(pilotPrefix)))].sort();
        let effectiveYglMode;
        if (team.routerSessionId === null || !team.routerLoaded) {
            effectiveYglMode = 'unloaded';
        }
        else if (team.routerPreset === null) {
            effectiveYglMode = 'unknown';
        }
        else if (team.routerPreset !== ROUTER_PRESET) {
            effectiveYglMode = 'non-router-preset';
        }
        else {
            effectiveYglMode = hostPreset.mode;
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
        };
    });
    return { hostPreset, teams };
}
