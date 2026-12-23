// @vitest-environment node
/** The team presets' ygl-trees server runs while a session of the preset is loaded, not from the host's start on. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject, name } from '../../src/superagent/ygl-local.ts'

const settle = () => new Promise(done => setTimeout(done, 20))

/** A host with two presets that hold the row, each its own. Sessions say which preset they are on; the registry finds that preset's service from them. */
async function host(opts: { start?: () => Promise<void>; stop?: () => Promise<void>; denied?: boolean } = {}) {
  const ctx = new Context(), log: string[] = [], warned: string[] = []
  const live = new Map<string, { id: string; preset: string }>()
  const rows = new Map<string, Context>()
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('agents', { list: () => [...live.values()] })
  ctx.provide('agentPresets', { serviceFor: (agent: { preset: string }, service: string) => {
    const row = rows.get(agent.preset)
    if (row === undefined) return undefined
    const store = (row as unknown as { reflect: { store: Record<symbol, { name: string; value: unknown; fiber: unknown }> } }).reflect.store
    return Object.getOwnPropertySymbols(store).map(key => store[key]!).find(impl => impl.name === service && impl.fiber === row.fiber)?.value
  } })
  const client = {
    name: 'mcp-client', inject: ['tools'],
    apply: async (own: Context, config: { serverName: string }) => {
      log.push(`start ${config.serverName}`)
      own.effect(() => async () => { await opts.stop?.(); log.push('stop') })
      await opts.start?.()
      log.push('ready')
    },
  }
  if (opts.denied === true) ctx.provide('profileContext', {})
  ctx.provide('loader', { ctx: {}, import: async (module: string) => module === '@deepseek-ai/dsh-mcp-client' ? client : { prepareProfileEntries: () => [{ disabled: true }] } })
  ctx.logger.warn = ((format: string, ...args: unknown[]) => { warned.push([format, ...args].join(' ')) }) as typeof ctx.logger.warn
  // The plugin's own listener is there before any preset.
  const seen: string[] = []
  ctx.on('agent/created', () => { seen.push(log.at(-1) ?? 'nothing'); return undefined })
  const mount = (preset: string, serverName: string) => ctx.plugin({ name, inject, apply: (own: Context, config: object) => { rows.set(preset, own); apply(own, config) } }, { serverName })
  const fiber = mount('team', 'ygl')
  await fiber; await mount('second', 'ygl of the second')
  return {
    ctx, log, warned, fiber, seen,
    /** As the host does it: in the registry first, then the awaited announcement, which only the agent's own preset hears. */
    load: async (id: string, preset = 'team') => { const agent = { id, preset }; live.set(id, agent); if (rows.has(preset)) await ctx.serial('agent/created', { agent } as never) },
    unload: (id: string) => { const agent = live.get(id)!; live.delete(id); if (rows.has(agent.preset)) ctx.emit('agent/disposed', { agent } as never) },
    choose: (id: string, preset: string) => { live.get(id)!.preset = preset; ctx.emit('agent-preset/selected' as never, id, preset) },
  }
}

describe('the ygl-trees server of a team preset', () => {
  let ctx: Context | undefined
  afterEach(async () => { vi.useRealTimers(); await ctx?.fiber.dispose(); ctx = undefined })

  it('is not started by the host\'s start, nor by a session of another preset', async () => {
    const h = await host(); ctx = h.ctx
    await h.load('plain', 'standard'); await settle()
    expect(h.log).toEqual([])
    // The preset registry refuses a preset whose row publishes its mark for everybody.
    expect(h.ctx.get('superagentYglRow')).toBeUndefined()
  })

  it('is each preset\'s own: a session of another team preset neither starts nor keeps it', async () => {
    const h = await host(); ctx = h.ctx
    await h.load('a'); await h.load('b', 'second')
    expect(h.log).toEqual(['start ygl', 'ready', 'start ygl of the second', 'ready'])
    h.unload('a'); await settle()
    expect(h.log.slice(4)).toEqual(['stop'])
  })

  it('keeps nobody waiting who is told of the session before it: the plugin knows the session at once', async () => {
    const h = await host({ start: settle }); ctx = h.ctx
    await h.load('a')
    expect(h.seen).toEqual(['nothing'])
  })

  it('has stopped before it starts again', async () => {
    const h = await host({ stop: async () => { await settle(); await settle(); await settle() } }); ctx = h.ctx
    await h.load('a'); h.unload('a'); await settle(); await h.load('b')
    expect(h.log).toEqual(['start ygl', 'ready', 'stop', 'start ygl', 'ready'])
  })

  it('is there when the first session of the preset begins, is shared, and stops with the last one', async () => {
    const h = await host({ start: settle }); ctx = h.ctx
    await Promise.all([h.load('a'), h.load('b')])
    expect(h.log).toEqual(['start ygl', 'ready'])
    await h.load('c'); h.unload('a'); h.unload('b'); await settle()
    expect(h.log).toEqual(['start ygl', 'ready'])
    h.unload('c'); await settle()
    expect(h.log).toEqual(['start ygl', 'ready', 'stop'])
    await h.load('a')
    expect(h.log.slice(3)).toEqual(['start ygl', 'ready'])
  })

  it('follows a blank session that is given the preset, or gives it up, after it was made', async () => {
    const h = await host(); ctx = h.ctx
    await h.load('blank', 'standard'); h.choose('blank', 'team'); await settle()
    expect(h.log).toEqual(['start ygl', 'ready'])
    h.choose('blank', 'standard'); await settle()
    expect(h.log.at(-1)).toBe('stop')
  })

  it('does not run on for a session that left while it was starting', async () => {
    let ready = (): void => {}
    const h = await host({ start: () => new Promise(done => { ready = done }) }); ctx = h.ctx
    const loading = h.load('a'); await settle()
    expect(h.log).toEqual(['start ygl'])
    h.unload('a'); ready(); await loading; await settle()
    expect(h.log).toEqual(['start ygl', 'ready', 'stop'])
  })

  it('holds a session back for ten seconds at most', async () => {
    vi.useFakeTimers()
    let ready = (): void => {}
    const h = await host({ start: () => new Promise(done => { ready = done }) }); ctx = h.ctx
    let begun = false
    const loading = h.load('a').then(() => { begun = true })
    await vi.advanceTimersByTimeAsync(9_900); expect(begun).toBe(false)
    await vi.advanceTimersByTimeAsync(200); expect(begun).toBe(true)
    await loading; ready()
  })

  it('a server that cannot be had costs the session nothing but its tools', async () => {
    const h = await host({ denied: true }); ctx = h.ctx
    await h.load('a')
    expect(h.log).toEqual([])
    expect(h.warned.join('\n')).toContain('the ygl-trees server did not follow its sessions')
  })

  it('goes with its preset', async () => {
    const h = await host(); ctx = h.ctx
    await h.load('a'); await h.fiber.dispose()
    expect(h.log).toEqual(['start ygl', 'ready', 'stop'])
  })
})
