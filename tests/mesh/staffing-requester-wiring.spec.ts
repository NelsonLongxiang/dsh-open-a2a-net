// @vitest-environment node
/**
 * #856 host wiring regression: proves that `src/index.ts` wires `cliDeposited` into `createStaffing` (`staffing-wiring.ts`)
 * so a CLI handle deposited locally on this host is rejected by `canvas.requester.add` with the local-deposit refusal
 * rather than falling through to remote home pinning.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return {
    ...actual,
    ensureTeamYglHome: async () => 'present',
    ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) =>
      actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }),
  }
})

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { signCard } from '../../src/card.ts'
import { issueOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { BUILDER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { MockGuiConnection, tmpHome } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

class MockPresets extends Service {
  presets = new Map<unknown, string>()
  constructor(ctx: Context) { super(ctx, 'agentPresets') }
  inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
    const id = this.presets.get(agentCtx)
    return id === undefined ? [] : [{ id }]
  }
}

interface TestAgent extends Agent {
  events: unknown[]
}

function makeAgent(id: string, name: string): TestAgent {
  const events: unknown[] = []
  return {
    id: SessionId(id),
    ctx: { sessionId: id },
    status: 'idle',
    session: { id: SessionId(id), events, title: name },
    events,
    followup(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
    steer(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
  } as unknown as TestAgent
}

const CONTROL_KEY = 'staffing-req-wiring-key'
const BUILDER_ID = 'session-b0000000bbbb0856'
const ROUTER_ID = 'session-a0000000aaaa0856'
const LOCAL_CLI = 'local-cli/a1b2c3d4e5f60718'

describe('#856 host wiring: local CLI deposit guard through src/index.ts and staffing-wiring.ts', () => {
  it('refuses canvas.requester.add for a handle deposited locally on the booted host (kills Q12/Q13)', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    const previewDelegate = issueOwnerDelegate(join(home, 'a2a', 'owner-delegates.json'), 'synthetic-preview-reader', 1, {
      read: path => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
      write: (path, value) => writeFileSync(path, value),
      random: () => ({ id: 'synthetic-preview', token: 'dshod_synthetic_' + 'p'.repeat(36) }),
      now: () => new Date(),
    })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(ManyAgents)
    await ctx.plugin(MockPresets)
    await ctx.plugin(MockGuiConnection)

    const agents = ctx.get('agents') as unknown as ManyAgents
    const presets = ctx.get('agentPresets') as unknown as MockPresets
    const builder = makeAgent(BUILDER_ID, 'Team Builder')
    const router = makeAgent(ROUTER_ID, 'Router')
    agents.map.set(BUILDER_ID, builder)
    agents.map.set(ROUTER_ID, router)
    presets.presets.set((builder as unknown as { ctx: unknown }).ctx, BUILDER_PRESET)
    presets.presets.set((router as unknown as { ctx: unknown }).ctx, ROUTER_PRESET)

    apply(ctx, {
      apiKey: CONTROL_KEY,
      session: 'req-wiring-host',
      team: 'dsh',
      routeTimeoutMs: 5_000,
      flushTimeoutMs: 300_000,
      announce: true,
      cardTtlMs: 172_800_000,
      agentName: 'req-wiring-host',
      peers: [],
      delegates: [],
      sessionNodes: true,
      wakeJoinedOnBoot: false,
      dshHome: home,
      superagent: true,
      // #967 S1: the apply below is let through by the owner's message (the old gate); this case tests the requester guard.
      superagentStructuredConsent: false,
    } as unknown as Config)

    try {
      ctx.emit('agent/created', { agent: builder as unknown as Agent })
      ctx.emit('agent/created', { agent: router as unknown as Agent })
      const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
      const baseUrl = `http://127.0.0.1:${port}`

      for (const id of [BUILDER_ID, ROUTER_ID]) {
        const res = await fetch(`${baseUrl}/__dsh_a2a/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' },
          body: JSON.stringify({ id }),
        })
        expect(res.ok).toBe(true)
      }

      // Deposit a real CLI handle locally on this host via the host's own /__dsh_a2a/cli-deposit route.
      const card = signCard(
        { name: 'local-cli', session: 'local-cli', team: LOCAL_CLI, capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 },
        generateKeyPairSync('ed25519').privateKey,
      )
      const depRes = await fetch(`${baseUrl}/__dsh_a2a/cli-deposit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' },
        body: JSON.stringify({ action: 'publish', card: JSON.stringify(card) }),
      })
      expect(await depRes.json()).toMatchObject({ ok: true })

      const tool = (name: string, args: Record<string, unknown>) =>
        ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: builder } as never) as Promise<Record<string, unknown>>

      // Create superagent team on ops-team.
      const created = await tool('superagent_blueprint_propose', {
        summary: 'Create ops-team',
        ops: [{ op: 'team.create', params: { canvas: 'ops-team', router: ROUTER_ID } }],
      })
      expect(created, JSON.stringify(created)).toMatchObject({ ok: true, state: 'awaiting' })
      builder.events.push({ type: 'user/message', time: Date.now() + 1_000, data: { id: 'owner-1', source: { kind: 'user' }, content: [{ type: 'text', text: '同意' }] } })
      expect(await tool('superagent_blueprint_apply', { id: created.id })).toMatchObject({ ok: true, state: 'done' })

      // The merged host context must feed BOTH the #1040 current-state diff and #856 requester preview to tool/page.
      const combined = await tool('superagent_blueprint_propose', {
        summary: 'Read both current session and requester context',
        ops: [{ op: 'session.join', params: { session: ROUTER_ID } }, { op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: LOCAL_CLI } }],
      })
      expect(combined).toMatchObject({ ok: true })
      const combinedText = String(combined.diff)
      expect(combinedText).toContain('现在：已入网')
      expect(combinedText).toContain('主机 ')
      expect(combinedText).toContain('团队画布 ops-team（团队 ')
      const preview = await fetch(
        baseUrl + '/__dsh_a2a/superagent/builder?view=blueprint&id=' + String(combined.id),
        { headers: { 'x-api-key': CONTROL_KEY, [OWNER_DELEGATE_HEADER]: previewDelegate.token, Connection: 'close' } },
      )
      expect(preview.status).toBe(200)
      const previewBody = await preview.json() as { blueprint: { diff: string[] } }
      expect(previewBody.blueprint.diff.join('\n')).toContain('现在：已入网')
      expect(previewBody.blueprint.diff.join('\n')).toContain('团队画布 ops-team（团队 ')

      // Propose & apply canvas.requester.add for the locally deposited CLI handle -> MUST fail with local-deposit refusal.
      const proposed = await tool('superagent_blueprint_propose', {
        summary: 'Attempt to add locally deposited CLI as external requester',
        ops: [{ op: 'canvas.requester.add', params: { canvas: 'ops-team', handle: LOCAL_CLI } }],
      })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true, state: 'awaiting' })
      builder.events.push({ type: 'user/message', time: Date.now() + 2_000, data: { id: 'owner-2', source: { kind: 'user' }, content: [{ type: 'text', text: '同意' }] } })
      const applied = await tool('superagent_blueprint_apply', { id: proposed.id })
      expect(applied).toMatchObject({ ok: true, state: 'failed' })
      expect(String(applied.reason)).toContain('deposited on this host')
    } finally {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
