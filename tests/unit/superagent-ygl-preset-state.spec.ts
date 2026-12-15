// @vitest-environment node
/**
 * wm#474 unit tests for the read-only host-side ygl preset & router inspection surface
 * (`buildSuperagentYglState` and `superagent-ygl-market` live mount tracking).
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply as applyYglMarket } from '../../src/superagent/ygl-market.ts'
import {
  activeMarketYglMounts,
  buildSuperagentYglState,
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
        urlConfigured: false,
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

  it('reports market streamable-http mode via status enum/booleans and never outputs host, port, path, or token from hostPreset', () => {
    const token = 'SYNTHETIC_SECRET_BEARER_TOKEN_474'
    const host = 'intranet-ygl-host.internal'
    const port = '9820'
    const pathSecret = 'path-credential-474'
    const view = buildSuperagentYglState({
      env: {
        [YGL_MCP_URL_ENV]: ` https://${host}:${port}/gateway/${pathSecret}/mcp `,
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
      urlConfigured: true,
      urlStatus: 'valid',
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
    const raw = JSON.stringify(view)
    expect(raw).not.toContain(token)
    expect(raw).not.toContain(host)
    expect(raw).not.toContain(port)
    expect(raw).not.toContain(pathSecret)
    expect(raw).not.toContain('https://')
  })

  it('defaults upstreamPrefix to ygllc and fails closed without leaking invalid URL credentials/query/fragment or invalid prefix', () => {
    const marker = 'SYNTHETIC_LEAK_MARKER_474'
    const defaultPrefixView = buildSuperagentYglState({
      env: { [YGL_MCP_URL_ENV]: 'https://intranet.internal:8443/secret-path/mcp' },
      activeMounts: [],
      teams: [],
    })
    expect(defaultPrefixView.hostPreset).toMatchObject({
      mode: 'market',
      urlConfigured: true,
      urlStatus: 'valid',
      upstreamPrefix: 'ygllc',
      prefixValid: true,
      tokenConfigured: false,
    })
    expect(JSON.stringify(defaultPrefixView)).not.toContain('intranet.internal')
    expect(JSON.stringify(defaultPrefixView)).not.toContain('8443')
    expect(JSON.stringify(defaultPrefixView)).not.toContain('secret-path')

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
        urlConfigured: true,
        urlStatus: 'invalid',
        upstreamPrefix: null,
        prefixValid: false,
      })
      expect(JSON.stringify(badView)).not.toContain(marker)
      expect(JSON.stringify(badView)).not.toContain('market.example')
    }
  })

  it('distinguishes router states and maps teamMarketYglPilot URL and failures to fixed codes without leaking URLs or raw upstream error text', () => {
    const pilotHost = 'pilot-internal.corp'
    const pilotPort = '9443'
    const pilotPathSecret = 'pilot-path-tok-474'
    const rawUpstreamLeak = 'HTTP 401 from https://upstream-secret.corp:9443/mcp?token=LEAK_ERR_474'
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
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/${pilotPathSecret}/mcp`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:alpha' } }],
          teamMcpStatuses: [{ name: 'market-ygl', state: 'ready', offered: 2 }],
        },
        {
          teamId: 'fail-catalog',
          canvas: 'beta',
          routerSessionId: 'session-r-wrong',
          routerLoaded: true,
          routerPreset: 'superagent-member',
          routerRegisteredYglTools: ['mcp__ygl__read'],
          routerExtraTools: [],
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/${pilotPathSecret}/mcp`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:beta' } }],
          teamMcpStatuses: [{ name: 'market-ygl', state: 'unavailable', offered: 0, problem: rawUpstreamLeak }],
        },
        {
          teamId: 'fail-seat',
          canvas: 'gamma',
          routerSessionId: 'session-r-unknown',
          routerLoaded: true,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: [],
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/${pilotPathSecret}/mcp`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:gamma' } }],
          teamMcpStatuses: [{ name: 'market-ygl', state: 'unavailable', offered: 2, problem: rawUpstreamLeak, faults: [{ seatId: 'seat-1', problem: rawUpstreamLeak }] }],
        },
        {
          teamId: 'fail-no-seat',
          canvas: 'delta',
          routerSessionId: null,
          routerLoaded: false,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: [],
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/${pilotPathSecret}/mcp`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:delta' } }],
          teamMcpStatuses: [{ name: 'market-ygl', state: 'no-seat', offered: 0, problem: rawUpstreamLeak }],
        },
        {
          teamId: 'fail-missing-status',
          canvas: 'epsilon',
          routerSessionId: null,
          routerLoaded: false,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: [],
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/mcp?bad=1`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:epsilon' } }],
          teamMcpStatuses: [],
        },
        {
          teamId: 'fail-server',
          canvas: 'zeta',
          routerSessionId: null,
          routerLoaded: false,
          routerPreset: null,
          routerRegisteredYglTools: [],
          routerExtraTools: [],
          teamMcpServers: [{ name: 'market-ygl', url: `https://${pilotHost}:${pilotPort}/${pilotPathSecret}/mcp`, transport: 'streamable-http', marketYgl: { prefix: 'ygl', scope: 'bench:zeta' } }],
          teamMcpStatuses: [{ name: 'market-ygl', state: 'unavailable', offered: 1, problem: rawUpstreamLeak }],
        },
      ],
    })
    expect(view.teams[0]).toEqual({
      teamId: 'primary',
      canvas: 'alpha',
      router: {
        sessionId: 'session-r-unloaded',
        loaded: false,
        preset: null,
        effectiveYglMode: 'unloaded',
        registeredYglTools: [],
        allowedYglTools: [],
        grantedMarketYglTools: ['team__market-ygl__ygl__read'],
      },
      teamMarketYglPilot: {
        server: 'market-ygl',
        urlStatus: 'valid',
        prefix: 'ygl',
        scope: 'bench:alpha',
        state: 'ready',
        offered: 2,
      },
    })
    expect(view.teams[1]?.router.effectiveYglMode).toBe('non-router-preset')
    expect(view.teams[1]?.teamMarketYglPilot).toEqual({
      server: 'market-ygl',
      urlStatus: 'valid',
      prefix: 'ygl',
      scope: 'bench:beta',
      state: 'unavailable',
      offered: 0,
      problemCode: 'catalog-unavailable',
    })
    expect(view.teams[2]?.router.effectiveYglMode).toBe('unknown')
    expect(view.teams[2]?.teamMarketYglPilot?.problemCode).toBe('seat-fault')
    expect(view.teams[3]?.teamMarketYglPilot?.problemCode).toBe('no-seat')
    expect(view.teams[4]?.teamMarketYglPilot).toMatchObject({ urlStatus: 'invalid', state: 'unavailable', problemCode: 'status-unavailable' })
    expect(view.teams[5]?.teamMarketYglPilot?.problemCode).toBe('server-unavailable')

    for (const row of view.teams) {
      expect(row.teamMarketYglPilot).not.toHaveProperty('url')
      expect(row.teamMarketYglPilot).not.toHaveProperty('problem')
    }
    const raw = JSON.stringify(view)
    expect(raw).not.toContain(pilotHost)
    expect(raw).not.toContain(pilotPort)
    expect(raw).not.toContain(pilotPathSecret)
    expect(raw).not.toContain('upstream-secret.corp')
    expect(raw).not.toContain('LEAK_ERR_474')
    expect(raw).not.toContain('https://')
  })

  it('tracks live superagent-ygl-market mounts and registered tools without leaking URLs or headers and cleans up on dispose', async () => {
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
    const mountHost = 'mount-intranet-host.internal'
    const mountPort = '9821'
    const mountPathSecret = 'mount-secret-path-474'
    await applyYglMarket(fakeCtx, {
      serverName: 'ygl',
      transport: 'streamable-http',
      url: `https://${mountHost}:${mountPort}/${mountPathSecret}/mcp`,
      upstreamPrefix: 'ygl',
      headers: { Authorization: `Bearer ${secret}` },
    })

    expect(registered).toEqual(['mcp__ygl__trees', 'mcp__ygl__read'])
    const during = activeMarketYglMounts()
    expect(during).toEqual([{
      urlStatus: 'valid',
      upstreamPrefix: 'ygl',
      tokenConfigured: true,
      registeredTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
    }])
    const rawDuring = JSON.stringify(during)
    expect(rawDuring).not.toContain(secret)
    expect(rawDuring).not.toContain(mountHost)
    expect(rawDuring).not.toContain(mountPort)
    expect(rawDuring).not.toContain(mountPathSecret)
    expect(rawDuring).not.toContain('https://')

    // Unregistering one tool updates the snapshot; disposing the scope removes the mount cleanly.
    toolDisposers[0]?.()
    expect(activeMarketYglMounts()[0]?.registeredTools).toEqual(['mcp__ygl__read'])
    for (const dispose of cleanups) dispose()
    expect(activeMarketYglMounts()).toEqual([])

    // Direct handle dispose is idempotent.
    const handle = trackMarketYglMount({ url: `https://${mountHost}:${mountPort}/${mountPathSecret}/mcp`, upstreamPrefix: 'ygllc', tokenConfigured: false })
    handle.registerTool('mcp__ygl__read')
    expect(activeMarketYglMounts()).toEqual([{
      urlStatus: 'valid',
      upstreamPrefix: 'ygllc',
      tokenConfigured: false,
      registeredTools: ['mcp__ygl__read'],
    }])
    handle.dispose()
    handle.dispose()
    expect(activeMarketYglMounts()).toEqual([])
  })
})
