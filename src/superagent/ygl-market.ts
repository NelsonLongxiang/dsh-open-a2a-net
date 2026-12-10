/** Mount the host's MCP client with the market's ygl names mapped at tool registration. */
import type { Context } from '@deepseek-ai/cordis'
import { MARKET_YGL_PREFIX, YGL_MCP_PREFIX_ENV, marketYglProblem } from './host/ygl-home.ts'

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
function aliasContext(ctx: Context, prefix: string): Context {
  const source = NAMESPACE + prefix + '__'
  const tools = {
    register(definition: Tool) {
      const name = definition.name
      const suffix = name.startsWith(source) ? name.slice(source.length) : ''
      if (!YGL_TOOLS.has(suffix)) return () => {}
      return ctx.tools.register({ ...definition, name: NAMESPACE + suffix })
    },
  }
  return new Proxy(ctx, {
    get(target, key) {
      if (key === 'tools') return tools
      return Reflect.get(target, key, target)
    },
  })
}

export async function apply(ctx: Context, config: MarketConfig): Promise<void> {
  const { url, headers, upstreamPrefix = 'ygllc' } = config
  const problem = marketYglProblem(url)
  if (problem !== undefined) throw new Error(problem)
  if (!url.trim()) throw new Error('SUPERAGENT_YGL_MCP_URL is required for the market preset')
  if (!MARKET_YGL_PREFIX.test(upstreamPrefix)) throw new Error(YGL_MCP_PREFIX_ENV + ' has an invalid upstream prefix')
  const loader = ctx.get('loader')!
  if (ctx.get('profileContext') !== undefined) {
    const boot = await loader.import('@deepseek-ai/dsh-app-boot') as {
      prepareProfileEntries?: (context: Context, rows: { name: string }[], base?: string) => { disabled?: unknown }[]
    }
    if (ctx.fiber.uid === null) return
    if (typeof boot.prepareProfileEntries !== 'function') throw new Error('superagent: host has no plugin compatibility preflight')
    const admitted = boot.prepareProfileEntries(ctx, [{ name: MCP_CLIENT }], ctx.baseUrl ?? loader.ctx.baseUrl)
    if (admitted.length !== 1 || admitted[0]?.disabled === true) throw new Error('superagent: host compatibility policy denied the market MCP client')
  }
  const client = await loader.import(MCP_CLIENT) as {
    Config?: (input: unknown) => unknown
    apply?: (context: Context, input: unknown) => Promise<void>
  }
  if (ctx.fiber.uid === null) return
  if (typeof client.apply !== 'function' || typeof client.Config !== 'function') throw new Error('superagent: incompatible market MCP client module')
  await client.apply(aliasContext(ctx, upstreamPrefix), client.Config({ serverName: 'ygl', transport: 'streamable-http', url: url.trim(), headers }))
}
