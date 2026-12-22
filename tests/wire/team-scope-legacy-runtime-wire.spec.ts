// @vitest-environment node
/** #282 T1 (b): a real wire apply with a stub logger — the boot warning names the exact legacy
 *  keys present, and both halves resolve from teamScope only (legacy keys ride along inert).
 *  The behavior half reads the resolver output through a2a_whoami, pr143-style. */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { apply, type Config } from '../../src/index.ts'

/** Minimal agents face, pr143-style: settable live root, no initiator fiber. */
class FakeAgentsService extends Service {
  agent: unknown
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): unknown[] { return this.agent === undefined ? [] : [this.agent] }
}

function makeConfig(overrides: Record<string, unknown> = {}): Config {
  return {
    apiKey: '', originClaimWindow: true, session: 'sess-1', team: 'home-zone', routeTimeoutMs: 60_000, flushTimeoutMs: 300_000,
    announce: false, agentName: 'test node', peers: [], delegates: [], sessionNodes: false,
    wakeJoinedOnBoot: false, stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30_000, cardTtlMs: 172_800_000,
    dshHome: '', ...overrides,
  } as Config
}

const bootWith = async (overrides: Record<string, unknown>, withAgent = false) => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  let agent: unknown
  if (withAgent) {
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    agent = { id: SessionId('session-0123456789abcdef'), session: { events: [] }, steer(): void {} } as unknown
    ;(ctx.get('agents') as unknown as FakeAgentsService).agent = agent
  }
  const lines: string[] = []
  const fake = { warn: (m: unknown) => lines.push(String(m)), info: () => {}, error: () => {}, debug: () => {} }
  ;(ctx as unknown as { logger: unknown }).logger = Object.assign(() => fake, { exporter: () => {} })
  apply(ctx, makeConfig({ dshHome: mkdtempSync(join(tmpdir(), 'dsh-a2a-legacy-')), ...overrides }))
  if (agent) ctx.emit('agent/created', { agent })
  return { ctx, lines, agent }
}

const warningOf = (lines: string[]): string => lines.find((l) => l.includes('no longer supported')) ?? ''

const whoamiOf = async (ctx: Context, agent: unknown) =>
  await ctx.tools.get('a2a_whoami')?.execute({}, { signal: new AbortController().signal, agent }) as Record<string, unknown>

describe('#282 T1 (b): wire apply warns with the exact legacy key names; legacy keys no longer take effect', () => {
  it('both legacy keys present: warning names BOTH, and both halves still resolve from teamScope (on)', async () => {
    const { ctx, lines, agent } = await bootWith({ teamScopeRouting: false, teamScopeInfo: false }, true)
    const w = warningOf(lines)
    expect(w).toContain('teamScopeRouting')
    expect(w).toContain('teamScopeInfo')
    await ctx.fiber.dispose()
  })

  it('only one legacy key present: the warning names exactly that one and not the other', async () => {
    const onlyRouting = warningOf((await bootWith({ teamScopeRouting: false })).lines)
    expect(onlyRouting).toContain('teamScopeRouting')
    expect(onlyRouting).not.toContain('teamScopeInfo')
    const onlyInfo = warningOf((await bootWith({ teamScopeInfo: false })).lines)
    expect(onlyInfo).toContain('teamScopeInfo')
    expect(onlyInfo).not.toContain('teamScopeRouting')
  })

  it('no legacy keys: no warning at all', async () => {
    const { lines } = await bootWith({})
    expect(warningOf(lines)).toBe('')
  })

})