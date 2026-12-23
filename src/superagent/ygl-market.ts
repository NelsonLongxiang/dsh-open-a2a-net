/** Mount the host's MCP client with the market's ygl names mapped at tool registration. */
import type { Context } from '@deepseek-ai/cordis'
import { MARKET_YGL_PREFIX, YGL_MCP_PREFIX_ENV, marketYglProblem } from './host/ygl-home.ts'
import { trackMarketYglMount, type MarketYglMountHandle } from './host/ygl-preset-state.ts'

export const name = 'superagent-ygl-market'
export const inject = ['loader', 'tools']
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const YGL_TOOLS = new Set(['trees', 'read', 'write', 'verify', 'doctor'])
const NAMESPACE = 'mcp__ygl__'

type MarketConfig = {
  serverName: 'ygl'
  transport: 'streamable-http'
  url: string
  headers: Record<string, string>
  upstreamPrefix?: string
}
type Tool = Parameters<Context['tools']['register']>[0]

/** Keep the client's connection and effects in the real preset scope. Change only registered names. */
function aliasContext(ctx: Context, prefix: string, mount: MarketYglMountHandle): Context {
  const source = NAMESPACE + prefix + '__'
  const tools = {
    register(definition: Tool) {
      const name = definition.name
      const suffix = name.startsWith(source) ? name.slice(source.length) : ''
      if (!YGL_TOOLS.has(suffix)) return () => {}
      const aliased = NAMESPACE + suffix
      const dispose = ctx.tools.register({ ...definition, name: aliased })
      mount.registerTool(aliased)
      return () => {
        mount.unregisterTool(aliased)
        return dispose()
      }
    },
  }
  return new Proxy(ctx, {
    get(target, key) {
      if (key === 'tools') return tools
      return Reflect.get(target, key, target)
    },
  })
}

/** The host's own MCP client, held to the host's plugin policy as any row is; undefined when the row was taken down meanwhile. */
export async function hostMcpClient(ctx: Context): Promise<{ Config?: (input: unknown) => unknown; apply?: (context: Context, input: unknown) => Promise<void> } | undefined> {
  const loader = ctx.get('loader')!
  if (ctx.get('profileContext') !== undefined) {
    const boot = await loader.import('@deepseek-ai/dsh-app-boot') as {
      prepareProfileEntries?: (context: Context, rows: { name: string }[], base?: string) => { disabled?: unknown }[]
    }
    if (ctx.fiber.uid === null) return undefined
    if (typeof boot.prepareProfileEntries !== 'function') throw new Error('superagent: host has no plugin compatibility preflight')
    const admitted = boot.prepareProfileEntries(ctx, [{ name: MCP_CLIENT }], ctx.baseUrl ?? loader.ctx.baseUrl)
    if (admitted.length !== 1 || admitted[0]?.disabled === true) throw new Error('superagent: host compatibility policy denied the MCP client')
  }
  const client = await loader.import(MCP_CLIENT) as object
  return ctx.fiber.uid === null ? undefined : client
}

export async function apply(ctx: Context, config: MarketConfig): Promise<void> {
  const { url, headers, upstreamPrefix = 'ygllc' } = config
  const problem = marketYglProblem(url)
  if (problem !== undefined) throw new Error(problem)
  if (!url.trim()) throw new Error('SUPERAGENT_YGL_MCP_URL is required for the market preset')
  if (!MARKET_YGL_PREFIX.test(upstreamPrefix)) throw new Error(YGL_MCP_PREFIX_ENV + ' has an invalid upstream prefix')
  const client = await hostMcpClient(ctx)
  if (client === undefined) return
  if (typeof client.apply !== 'function' || typeof client.Config !== 'function') throw new Error('superagent: incompatible market MCP client module')
  const tokenConfigured = Object.entries(headers ?? {}).some(([key, value]) => key.toLowerCase() === 'authorization' && typeof value === 'string' && value.trim() !== '')
  const mount = trackMarketYglMount({ url: url.trim(), upstreamPrefix, tokenConfigured })
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { mount.dispose() })
  try {
    await client.apply(aliasContext(ctx, upstreamPrefix, mount), client.Config({ serverName: 'ygl', transport: 'streamable-http', url: url.trim(), headers }))
  } catch (error) {
    mount.dispose()
    throw error
  }
}
