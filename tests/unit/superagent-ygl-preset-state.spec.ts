// @vitest-environment node
/**
 * wm#474 unit tests for the read-only host-side ygl preset & router inspection surface
 * (`buildSuperagentYglState`, `sanitizeMarketYglUrl`, and `superagent-ygl-market` live mount tracking).
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply as applyYglMarket } from '../../src/superagent/ygl-market.ts'
import {
  activeMarketYglMounts,
  buildSuperagentYglState,
  sanitizeMarketYglUrl,
  trackMarketYglMount,
} from '../../src/superagent/host/ygl-preset-state.ts'
import { ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV, YGL_MCP_URL_ENV } from '../../src/superagent/host/ygl-home.ts'

describe('wm#474 read-only ygl preset state', () => {
  it('reports local stdio mode when SUPERAGENT_YGL_MCP_URL is unset or blank without leaking filesystem paths', () => {
    const view = buildSuperagentYglState({
      env: { SUPERAGENT_YGL_HOME: '/Users/secret-owner/private-ygl-dir' },
      activeMounts: [],
      teams: [{
        teamId: 'primary',
        canvas: 'ops',
        routerSessionId: 'session-r1',
        routerLoaded: true,
        routerPreset: ROUTER_PRESET,
        routerRegisteredYglTools: ['mcp__ygl__write', 'mcp__ygl__read', 'mcp__ygl__trees'],
        routerExtraTools: [],
        teamMcpServers: [],
        teamMcpStatuses: [],
      }],
    })
    expect(view).toEqual({
      hostPreset: {
        mode: 'local',
        transport: 'stdio',
        homeConfigured: true,
        activeMarketMounts: [],
      },
      teams: [{
        teamId: 'primary',
        canvas: 'ops',
        router: {
          sessionId: 'session-r1',
          loaded: true,
          preset: ROUTER_PRESET,
          effectiveYglMode: 'local',
          registeredYglTools: ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write'],
          allowedYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
          grantedMarketYglTools: [],
        },
        teamMarketYglPilot: null,
      }],
    })
    expect(JSON.stringify(view)).not.toContain('secret-owner')
    expect(JSON.stringify(view)).not.toContain('private-ygl-dir')
  })

  it('reports market streamable-http mode with sanitized URL, effective prefix, and tokenConfigured bool without leaking token bytes', () => {
    const token = 'SYNTHETIC_SECRET_BEARER_TOKEN_474'
    const view = buildSuperagentYglState({
      env: {
        [YGL_MCP_URL_ENV]: ' https://market.example/mcp ',
        [YGL_MCP_PREFIX_ENV]: 'ygl',
        [YGL_MCP_TOKEN_ENV]: token,
      },
      activeMounts: [],
      teams: [{
        teamId: 'primary',
        canvas: 'ops',
        routerSessionId: 'session-r1',
        routerLoaded: true,
        routerPreset: ROUTER_PRESET,
        routerRegisteredYglTools: ['mcp__ygl__trees', 'mcp__ygl__read'],
        routerExtraTools: [],
        teamMcpServers: [],
        teamMcpStatuses: [],
      }],
    })
    expect(view.hostPreset).toEqual({
      mode: 'market',
      transport: 'streamable-http',
      url: 'https://market.example/mcp',
      urlValid: true,
      upstreamPrefix: 'ygl',
      prefixValid: true,
      tokenConfigured: true,
      activeMarketMounts: [],
    })
    expect(view.teams[0]?.router).toEqual({
      sessionId: 'session-r1',
      loaded: true,
      preset: ROUTER_PRESET,
      effectiveYglMode: 'market',
      registeredYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
      allowedYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
      grantedMarketYglTools: [],
    })
    expect(JSON.stringify(view)).not.toContain(token)
  })

  it('defaults upstreamPrefix to ygllc and fails closed without leaking invalid URL credentials/query/fragment or invalid prefix', () => {
    const marker = 'SYNTHETIC_LEAK_MARKER_474'
    const defaultPrefixView = buildSuperagentYglState({
      env: { [YGL_MCP_URL_ENV]: 'https://market.example/mcp' },
      activeMounts: [],
      teams: [],
    })
    expect(defaultPrefixView.hostPreset).toMatchObject({
      mode: 'market',
      url: 'https://market.example/mcp',
      urlValid: true,
      upstreamPrefix: 'ygllc',
      prefixValid: true,
      tokenConfigured: false,
    })

    for (const badUrl of [
      `https://user:${marker}@market.example/mcp`,
      `https://market.example/mcp?token=${marker}`,
      `https://market.example/mcp#${marker}`,
      `not-a-url-${marker}`,
    ]) {
      const badView = buildSuperagentYglState({
        env: { [YGL_MCP_URL_ENV]: badUrl, [YGL_MCP_PREFIX_ENV]: `BAD_${marker}` },
        activeMounts: [],
        teams: [],
      })
      expect(badView.hostPreset).toMatchObject({
        mode: 'market',
        url: null,
        urlValid: false,
        upstreamPrefix: null,
        prefixValid: false,
      })
      expect(JSON.stringify(badView)).not.toContain(marker)
    }

    expect(sanitizeMarketYglUrl(`https://u:${marker}@market.example/mcp?q=${marker}#${marker}`)).toBe('https://market.example/mcp')
    expect(sanitizeMarketYglUrl('ftp://market.example/mcp')).toBeNull()
  })

  it('distinguishes unloaded, unknown-preset, and non-router-preset routers and reports per-team marketYgl pilot state', () => {
    const view = buildSuperagentYglState({
      env: {},
      activeMounts: [],
      teams: [
        {
          teamId: 'primary',
          canvas: 'alpha',
          routerSessionId: 'session-r-unloaded',
          routerLoaded: false,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: ['team__market-ygl__ygl__read', 'unrelated_tool'],
          teamMcpServers: [{ name: 'market-ygl', url: 'https://market.example/mcp', transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:alpha' } }],
          teamMcpStatuses: [{ name: 'market-ygl', url: 'https://market.example/mcp', state: 'ready', offered: 2, seats: [] }],
        },
        {
          teamId: 'secondary',
          canvas: 'beta',
          routerSessionId: 'session-r-wrong',
          routerLoaded: true,
          routerPreset: 'superagent-member',
          routerRegisteredYglTools: ['mcp__ygl__read'],
          routerExtraTools: [],
          teamMcpServers: [],
          teamMcpStatuses: [],
        },
        {
          teamId: 'tertiary',
          canvas: null,
          routerSessionId: 'session-r-unknown',
          routerLoaded: true,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: [],
          teamMcpServers: [],
          teamMcpStatuses: [],
        },
      ],
    })
    expect(view.teams[0]).toMatchObject({
      teamId: 'primary',
      router: {
        sessionId: 'session-r-unloaded',
        loaded: false,
        effectiveYglMode: 'unloaded',
        grantedMarketYglTools: ['team__market-ygl__ygl__read'],
      },
      teamMarketYglPilot: {
        server: 'market-ygl',
        url: 'https://market.example/mcp',
        prefix: 'ygl',
        scope: 'bench:alpha',
        state: 'ready',
        offered: 2,
      },
    })
    expect(view.teams[1]?.router.effectiveYglMode).toBe('non-router-preset')
    expect(view.teams[2]?.router.effectiveYglMode).toBe('unknown')
  })

  it('tracks live superagent-ygl-market mounts and registered tools without leaking headers and cleans up on dispose', async () => {
    const cleanups: Array<() => void> = []
    const registered: string[] = []
    const toolDisposers: Array<() => void> = []
    const fakeCtx = {
      fiber: { uid: 1 },
      get(key: string) {
        if (key === 'loader') {
          return {
            ctx: {},
            async import(specifier: string) {
              expect(specifier).toBe('@deepseek-ai/dsh-mcp-client')
              return {
                Config: (input: unknown) => input,
                apply: async (aliasedCtx: Context) => {
                  toolDisposers.push(aliasedCtx.tools.register({ name: 'mcp__ygl__ygl__trees' } as never))
                  toolDisposers.push(aliasedCtx.tools.register({ name: 'mcp__ygl__ygl__read' } as never))
                  // Non-matching prefix tool must be ignored and never tracked.
                  aliasedCtx.tools.register({ name: 'mcp__ygl__other__write' } as never)
                },
              }
            },
          }
        }
        return undefined
      },
      tools: {
        register(def: { name: string }) {
          registered.push(def.name)
          return () => {}
        },
      },
      effect(fn: () => () => void) {
        cleanups.push(fn())
      },
    } as unknown as Context

    const secret = 'SYNTHETIC_MOUNT_HEADER_SECRET_474'
    await applyYglMarket(fakeCtx, {
      serverName: 'ygl',
      transport: 'streamable-http',
      url: 'https://market.example/mcp',
      upstreamPrefix: 'ygl',
      headers: { Authorization: `Bearer ${secret}` },
    })

    expect(registered).toEqual(['mcp__ygl__trees', 'mcp__ygl__read'])
    const during = activeMarketYglMounts()
    expect(during).toEqual([{
      url: 'https://market.example/mcp',
      upstreamPrefix: 'ygl',
      tokenConfigured: true,
      registeredTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
    }])
    expect(JSON.stringify(during)).not.toContain(secret)

    // Unregistering one tool updates the snapshot; disposing the scope removes the mount cleanly.
    toolDisposers[0]?.()
    expect(activeMarketYglMounts()[0]?.registeredTools).toEqual(['mcp__ygl__read'])
    for (const dispose of cleanups) dispose()
    expect(activeMarketYglMounts()).toEqual([])

    // Direct handle dispose is idempotent.
    const handle = trackMarketYglMount({ url: 'https://market.example/mcp', upstreamPrefix: 'ygllc', tokenConfigured: false })
    handle.registerTool('mcp__ygl__read')
    expect(activeMarketYglMounts()).toHaveLength(1)
    handle.dispose()
    handle.dispose()
    expect(activeMarketYglMounts()).toEqual([])
  })
})
