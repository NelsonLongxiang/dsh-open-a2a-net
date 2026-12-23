/**
 * The team presets' ygl-trees server (`mcp__ygl__*`), running while a session of the preset is loaded. The host mounts every
 * preset at its start, and a plain MCP row starts its server along with it: four processes of about 56 MiB each on a host that
 * has no superagent session at all.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent-ygl
 */
import type { Context } from '@deepseek-ai/cordis'
import { hostMcpClient } from './ygl-market.ts'

export const name = 'superagent-ygl'
export const inject = ['loader', 'tools', 'agents', 'agentPresets']

/** Longest a session waits for the server before it starts; the tools then join when they are there. */
const WAIT_MS = 10_000
const MARK = 'superagentYglRow'
type Presets = { serviceFor(agent: object, name: string): unknown }

/** @param config - the MCP client's own configuration, passed on as it is. */
export function apply(ctx: Context, config: object): void {
  // A service in a realm of its own: the preset registry finds it from exactly the sessions composed with this row.
  const mark = {}
  ctx.isolate(MARK).provide(MARK, mark)
  const presets = (ctx as unknown as { agentPresets: Presets }).agentPresets
  const used = (): boolean => ctx.agents.list().some(agent => presets.serviceFor(agent, MARK) === mark)
  let server: { dispose(): Promise<void> } | undefined
  let last = Promise.resolve()
  const follow = (): Promise<void> => last = last.then(async () => {
    if ((server !== undefined) === used()) return
    if (server !== undefined) { const old = server; server = undefined; await old.dispose(); return }
    const client = await hostMcpClient(ctx)
    if (client !== undefined) await (server = ctx.plugin(client as Parameters<Context['plugin']>[0], config))
  }).catch((error: unknown) => { ctx.logger.warn('superagent: the ygl-trees server did not follow its sessions: %s', String(error)) })
  // The host awaits these listeners before a session's first turn, so the tools are in its first request. The plugin's own comes
  // first: a session is known to it before anything here takes time (what a router may use is narrowed again: `RoleTools.sync`).
  ctx.on('agent/created', async () => { await Promise.race([follow(), new Promise(done => { setTimeout(done, WAIT_MS).unref() })]); return undefined })
  ctx.on('agent/disposed', () => { void follow() })
  // A blank session that is given another preset has been announced under the old one.
  ctx.on('agent-preset/selected' as 'agent/disposed', () => { void follow() })
}
