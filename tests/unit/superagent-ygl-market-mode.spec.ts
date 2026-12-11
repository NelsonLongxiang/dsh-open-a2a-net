// @vitest-environment node
/**
 * wm#474 follow-up: the team presets' ygl MCP server (`mcp__ygl__*`) can, as a host option, go through the workbench
 * market over Streamable HTTP instead of starting `ygl-trees mcp` locally. Unset (`SUPERAGENT_YGL_MCP_URL` blank or absent)
 * keeps the local rows exactly as before; set, one market row loads in their place, under the same server name so the host's
 * per-role narrowing of `mcp__ygl__*` and its cards/ready gate keep working.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV, YGL_MCP_URL_ENV, marketYglProblem } from '../../src/superagent/host/ygl-home.ts'

const requireLoader = createRequire(import.meta.resolve('@deepseek-ai/cordis-plugin-loader'))
const { load } = requireLoader('js-yaml')
const { entryListSchema, applyEntryPatches } = requireLoader('@deepseek-ai/cordis-plugin-include')
interface Row { id: string; name: string; disabled?: boolean | { __jsExpr: string }; config?: Record<string, any> }

describe('marketYglProblem: the market route is a valid http(s) endpoint or nothing', () => {
  it('accepts nothing (local mode) and an absolute http(s) URL', () => {
    expect(marketYglProblem(undefined)).toBeUndefined()
    expect(marketYglProblem('')).toBeUndefined()
    expect(marketYglProblem('   ')).toBeUndefined()
    expect(marketYglProblem('https://market.example/mcp')).toBeUndefined()
    expect(marketYglProblem('http://127.0.0.1:9800/mcp')).toBeUndefined()
  })

  it('refuses what would silently misroute: relative, other schemes, spaces, credentials in the URL', () => {
    for (const bad of ['/mcp', 'ftp://x/mcp', 'market.example/mcp', 'https://a b/mcp', 'https://user:pw@market.example/mcp', 'https://market.example/mcp?token=abc']) {
      expect(marketYglProblem(bad), bad).toMatch(/SUPERAGENT_YGL_MCP_URL/)
    }
  })
})

describe('the ygl MCP rows of every team preset under the two modes', () => {
  const rows: Row[] = applyEntryPatches([], load(readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'), { schema: entryListSchema }), (w: string) => { throw Error(w) })
  const presets = rows.filter(row => row.name === '@deepseek-ai/dsh-agent-preset' && ['superagent-router', 'superagent-member', 'superagent-member-work', 'superagent-observer'].includes(row.config?.id))
  // The loader's own evaluator: `with (ctx) { return eval(expr) }` (cordis-plugin-loader config/utils).
  // eslint-disable-next-line no-new-func
  const evaluate = new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }') as (ctx: object, expr: string) => unknown
  const value = (node: unknown, ctx: object): unknown => node !== null && typeof node === 'object' && '__jsExpr' in node ? evaluate(ctx, (node as { __jsExpr: string }).__jsExpr) : node
  const plugin = (preset: Row, id: string): Row | undefined => (preset.config!.plugins as Row[]).find(p => p.id === id)
  /** The host as a preset row sees it when the row loads. */
  const host = (env: Record<string, string>, platform = 'linux') => ({ process: { platform, execPath: '/node/node', env, getBuiltinModule: (name: string) => name === 'node:path' ? { delimiter: ':', join: (...p: string[]) => p.join('/') } : name === 'node:os' ? { homedir: () => '/home/o' } : undefined } })
  const url = 'https://market.example/mcp'

  it('is the router, both member presets and the observer preset', () => {
    expect(presets.map(p => p.config!.id)).toEqual(['superagent-router', 'superagent-member', 'superagent-member-work', 'superagent-observer'])
  })

  it('covers four preset blocks (the member block is cloned for member-work)', () => {
    const text = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
    expect(text.split('\n').filter(line => line.trim() === '- id: mcp-ygl')).toHaveLength(4)
    expect(text.split('\n').filter(line => line.trim() === '- id: mcp-ygl-market')).toHaveLength(4)
  })

  describe('local mode (the default: no market URL)', () => {
    it('loads the two local stdio rows on their own platform and never the market row', () => {
      for (const preset of presets) {
        for (const [platform, on, off] of [['linux', 'mcp-ygl', 'mcp-ygl-win'], ['win32', 'mcp-ygl-win', 'mcp-ygl']] as const) {
          const ctx = host({ HOME: '/home/o' }, platform)
          expect(value(plugin(preset, on)!.disabled, ctx), preset.config!.id + ' ' + on).toBe(false)
          expect(value(plugin(preset, off)!.disabled, ctx), preset.config!.id + ' ' + off).toBe(true)
        }
        expect(value(plugin(preset, 'mcp-ygl-market')!.disabled, host({ HOME: '/home/o' }, 'linux'))).toBe(true)
        expect(value(plugin(preset, 'mcp-ygl-market')!.disabled, host({ USERPROFILE: 'C:\\Users\\o' }, 'win32'))).toBe(true)
      }
    })

    it('treats a blank or whitespace URL as not configured', () => {
      for (const blank of ['', '   ']) {
        const ctx = host({ HOME: '/home/o', [YGL_MCP_URL_ENV]: blank }, 'linux')
        for (const preset of presets) {
          expect(value(plugin(preset, 'mcp-ygl')!.disabled, ctx)).toBe(false)
          expect(value(plugin(preset, 'mcp-ygl-market')!.disabled, ctx)).toBe(true)
        }
      }
    })
  })

  describe('market mode (SUPERAGENT_YGL_MCP_URL set)', () => {
    const ctxWith = (env: Record<string, string>) => host(env, 'linux')

    it('loads the market row on both platforms and disables both local rows', () => {
      for (const preset of presets) {
        const ctx = ctxWith({ HOME: '/home/o', [YGL_MCP_URL_ENV]: url })
        expect(value(plugin(preset, 'mcp-ygl')!.disabled, ctx)).toBe(true)
        expect(value(plugin(preset, 'mcp-ygl-win')!.disabled, ctx)).toBe(true)
        expect(value(plugin(preset, 'mcp-ygl-market')!.disabled, ctx)).toBe(false)
        expect(value(plugin(preset, 'mcp-ygl-market')!.disabled, host({ USERPROFILE: 'C:\\Users\\o', [YGL_MCP_URL_ENV]: url }, 'win32'))).toBe(false)
      }
    })

    it('is Streamable HTTP to the configured endpoint under the same server name, so mcp__ygl__* keeps its role narrowing', () => {
      const market = plugin(presets[0], 'mcp-ygl-market')!.config!
      expect(market.serverName).toBe('ygl')
      expect(market.transport).toBe('streamable-http')
      expect(value(market.url, ctxWith({ [YGL_MCP_URL_ENV]: url }))).toBe(url)
      expect(value(market.upstreamPrefix, ctxWith({}))).toBe('ygllc')
      expect(value(market.upstreamPrefix, ctxWith({ [YGL_MCP_PREFIX_ENV]: ' other ' }))).toBe('other')
      // The same row in all four presets.
      for (const preset of presets) expect(plugin(preset, 'mcp-ygl-market')!.config).toEqual(market)
    })

    it('sends the bearer only when SUPERAGENT_YGL_MCP_TOKEN is set, and never a literal token in the file', () => {
      const market = plugin(presets[0], 'mcp-ygl-market')!.config!
      expect(value(market.headers, ctxWith({ [YGL_MCP_URL_ENV]: url }))).toEqual({})
      expect(value(market.headers, ctxWith({ [YGL_MCP_URL_ENV]: url, [YGL_MCP_TOKEN_ENV]: 'tok-1' }))).toEqual({ Authorization: 'Bearer tok-1' })
      expect(value(market.headers, ctxWith({ [YGL_MCP_URL_ENV]: url, [YGL_MCP_TOKEN_ENV]: '  ' }))).toEqual({})
      expect(JSON.stringify(market)).not.toMatch(/Bearer [A-Za-z0-9._-]{12,}/)
    })

    it('leaves the local rows\' own configuration untouched (only their disabled expression grew)', () => {
      for (const preset of presets) {
        const local = plugin(preset, 'mcp-ygl')!.config!, win = plugin(preset, 'mcp-ygl-win')!.config!
        expect(local.transport).toBe('stdio')
        expect(local.command).toBe('sh')
        expect(local.args).toEqual(['-c', 'YGL_SESSION="superagent-$$" exec ygl-trees mcp'])
        expect(win.transport).toBe('stdio')
        expect(win.env.ELECTRON_RUN_AS_NODE).toBe('1')
      }
    })
  })
})

describe('the host checks the market route at start, fail-closed', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  afterEach(() => warn.mockClear())

  it('says nothing in local mode', async () => {
    const { ensureMarketYglRoute } = await import('../../src/superagent/host/ygl-home.ts')
    expect(ensureMarketYglRoute({ HOME: '/home/o' })).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('passes a configured endpoint through and refuses a malformed one without falling back silently', async () => {
    const { ensureMarketYglRoute } = await import('../../src/superagent/host/ygl-home.ts')
    const env = { HOME: '/home/o', [YGL_MCP_URL_ENV]: ' https://market.example/mcp ' }
    expect(ensureMarketYglRoute(env)).toBe('https://market.example/mcp')
    expect(env[YGL_MCP_URL_ENV]).toBe('https://market.example/mcp')
    expect(() => ensureMarketYglRoute({ HOME: '/home/o', [YGL_MCP_URL_ENV]: 'market.example/mcp' })).toThrow(/SUPERAGENT_YGL_MCP_URL/)
  })

  it('names the variable and validation reason without exposing rejected input in startup diagnostics', async () => {
    const { ensureMarketYglRoute } = await import('../../src/superagent/host/ygl-home.ts')
    const marker = 'SYNTHETIC_YGL_DIAGNOSTIC_MARKER'
    for (const bad of [
      'invalid ' + marker,
      'https://user:' + marker + '@market.example/mcp',
      'https://market.example/mcp?token=' + marker,
      'https://market.example/mcp#' + marker,
    ]) {
      const error = (() => {
        try { ensureMarketYglRoute({ [YGL_MCP_URL_ENV]: bad }) } catch (caught) { return caught }
      })()
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toMatch(/SUPERAGENT_YGL_MCP_URL must be/)
      expect(String((error as Error).stack)).not.toContain(marker)
    }
    expect(warn).not.toHaveBeenCalled()
    expect(() => ensureMarketYglRoute({ [YGL_MCP_URL_ENV]: 'https://market.example/mcp', [YGL_MCP_PREFIX_ENV]: marker })).toThrow(/^SUPERAGENT_YGL_MCP_PREFIX must be a lowercase letter followed by up to 15 lowercase letters or digits$/)
    expect(ensureMarketYglRoute({ [YGL_MCP_PREFIX_ENV]: marker })).toBeUndefined()
  })
})
