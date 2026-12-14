// @vitest-environment node
/**
 * #903 Slice (5) real-host mesh test:
 * - Boots a real DSH host with `apply()` and verifies `GET /__dsh_a2a/superagent/builder?view=plan&id=<planId>`:
 *   1. Beyond 20 blueprints (> INVENTORY_VIEW_LIMIT), `view=plan` returns the oldest matching blueprint with zero truncation
 *      while `view=inventory` only returns the newest 20;
 *   2. A request thread with no drafted blueprint yet is returned with `awaitingDraft: true`;
 *   3. A scoped delegate carrying `builder.read` is admitted (200), while a scoped delegate without `builder.read` is refused
 *      (403 `owner-delegate-scope`);
 *   4. `collectPlan()` against this live host uses `plan-view` in 1 request with `ok: true, truncated: false`, and carries
 *      no ops, diff, or request text.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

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
import type { Config } from '../../src/index.ts'
import { issueOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { BUILDER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { collectPlan, INVENTORY_VIEW_LIMIT } from '../../cli/user-plan.mjs'
import { cliEnv, MockGuiConnection, tmpHome } from './harness.ts'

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

function makeAgent(id: string, name: string): Agent & { events: unknown[] } {
  const events: unknown[] = []
  return {
    id: SessionId(id),
    ctx: { sessionId: id },
    status: 'idle',
    session: { id: SessionId(id), events, title: name },
    events,
    followup(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
    steer(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
  } as unknown as Agent & { events: unknown[] }
}

const BUILDER_ID = 'session-b0000000bbbb0099'
const ROUTER_ID = 'session-a0000000aaaa0099'

async function boot(node = 'solo') {
  // Each deployed node loads its own delegate verifier. Isolate the module graph as well as
  // the listener and home when several nodes run in this test process.
  vi.resetModules()
  const { apply } = await import('../../src/index.ts')
  const controlKey = `fixture-builder-plan-${node}`
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let seq = 0
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, v: string) => writeFileSync(p, v),
    random: () => { const id = `del-plan-${++seq}`; return { token: `dshod_pl_${'p'.repeat(36)}_${node}_${seq}`, id } },
    now: () => new Date(),
  }
  const legacyToken = issueOwnerDelegate(storePath, 'coord-legacy', 7, io).token
  const readScopedToken = issueOwnerDelegate(storePath, 'coord-reader', 7, io, ['builder.read']).token
  const wrongScopedToken = issueOwnerDelegate(storePath, 'coord-team', 7, io, ['team.read']).token

  const ctx = new Context()
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockGuiConnection)

  const builder = makeAgent(BUILDER_ID, '组队顾问')
  const router = makeAgent(ROUTER_ID, '总工')
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  agents.map.set(BUILDER_ID, builder)
  agents.map.set(ROUTER_ID, router)
  presets.presets.set(builder.ctx, BUILDER_PRESET)
  presets.presets.set(router.ctx, ROUTER_PRESET)

  apply(ctx, {
    apiKey: controlKey,
    session: `plan-test-host-${node}`,
    team: `plan-test-${node}`,
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: `plan-test-host-${node}`,
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    dshHome: home,
    superagent: true,
    superagentStructuredConsent: false,
  } as unknown as Config)

  for (const a of [builder, router]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const server = ctx.get('webServer') as unknown as { port: number }
  const baseUrl = `http://127.0.0.1:${String(server.port)}`

  const api = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': controlKey, [OWNER_DELEGATE_HEADER]: token },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const tool = (name: string, args: Record<string, unknown>) =>
    ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: builder } as never) as Promise<Record<string, any>>

  return {
    baseUrl, controlKey, legacyToken, readScopedToken, wrongScopedToken, api, tool,
    dispose: async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) },
  }
}

describe('#903 CLI aggregation across three isolated hosts', () => {
  it('rolls up inventory and a shared plan, then reports a scope refusal without dropping healthy nodes', async () => {
    const cliHome = tmpHome()
    onTestFinished(() => rmSync(cliHome, { recursive: true, force: true }))

    const hosts = []
    for (const label of ['alpha', 'beta', 'gamma']) {
      const host = await boot(label)
      onTestFinished(host.dispose)
      hosts.push(host)
    }
    expect(new Set(hosts.map(host => host.baseUrl)).size, JSON.stringify(hosts.map(host => host.baseUrl))).toBe(3)
    const plan = 'three-node-rollout'
    const threads = []
    const blueprintIds = []
    for (const [index, host] of hosts.entries()) {
      const response = await host.api('POST', '/__dsh_a2a/superagent/builder', host.legacyToken, {
        action: 'request', builder: BUILDER_ID, scene: `phase-${index}`, plan, text: `private-fixture-${index}`,
      })
      const thread = await response.json() as { ok: boolean; id: string }
      expect(response.status, `node ${index}: ${JSON.stringify(thread)}`).toBe(200)
      expect(thread).toMatchObject({ ok: true, id: expect.any(String) })
      threads.push(thread.id)
      if (index === 1) continue
      const blueprint = await host.tool('superagent_blueprint_propose', {
        summary: `blueprint-${index}`,
        ops: [{ op: 'session.seatName.set', params: { session: ROUTER_ID, name: `proposed-seat-${index}` } }],
      })
      expect(blueprint.ok).toBe(true)
      blueprintIds.push(blueprint.id)
    }

    const setDelegates = (middle?: { key: string; token: string }) => {
      const homes = Object.fromEntries(hosts.map((host, index) => [host.baseUrl,
        index === 1 && middle ? middle : { key: host.controlKey, token: host.readScopedToken },
      ]))
      writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes }))
    }
    const run = (args: string[]) => new Promise<{ code: number; stdout: string }>((resolve, reject) => {
      execFile(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), 'user', 'builder', ...args, '--all', '--json'], {
        env: cliEnv(cliHome), encoding: 'utf8', timeout: 15_000,
      }, (error, stdout) => {
        if (error && typeof error.code !== 'number') { reject(error); return }
        resolve({ code: error?.code ?? 0, stdout })
      })
    })

    setDelegates()
    const inventory = await run(['inventory'])
    expect(inventory.code).toBe(0)
    expect(JSON.parse(inventory.stdout)).toMatchObject({ ok: true, nodes: 3, failed: 0, results: [
      { home: hosts[0]!.baseUrl, ok: true, staffing: [{ id: blueprintIds[0] }] },
      { home: hosts[1]!.baseUrl, ok: true, staffing: [] },
      { home: hosts[2]!.baseUrl, ok: true, staffing: [{ id: blueprintIds[1] }] },
    ] })
    const all = await run(['plan', plan])
    expect(all.code).toBe(0)
    expect(JSON.parse(all.stdout)).toMatchObject({ ok: true, plan, summary: {
      nodes: 3, answered: 3, failed: 0, blueprints: 2, threads: 3, awaitingDraft: 1, byState: { awaiting: 2 },
    }, nodes: [
      { home: hosts[0]!.baseUrl, source: 'plan-view', blueprints: [{ id: blueprintIds[0] }], threads: [{ id: threads[0], awaitingDraft: false }] },
      { home: hosts[1]!.baseUrl, source: 'plan-view', blueprints: [], threads: [{ id: threads[1], awaitingDraft: true }] },
      { home: hosts[2]!.baseUrl, source: 'plan-view', blueprints: [{ id: blueprintIds[1] }], threads: [{ id: threads[2], awaitingDraft: false }] },
    ] })
    expect(all.stdout).not.toContain('private-fixture-')
    expect(all.stdout).not.toContain('proposed-seat-')

    const [alpha, beta, gamma] = hosts
    // A scoped builder.read delegate can open this route on its own. Use the same legacy
    // delegate in both reads to exercise the control key gate and vary only the key.
    setDelegates({ key: beta!.controlKey, token: beta!.legacyToken })
    const correctKey = await run(['inventory'])
    expect(correctKey.code).toBe(0)
    expect(JSON.parse(correctKey.stdout)).toMatchObject({ ok: true, nodes: 3, failed: 0 })

    setDelegates({ key: alpha!.controlKey, token: beta!.legacyToken })
    const wrongKey = await run(['inventory'])
    expect(wrongKey.code).toBe(1)
    expect(JSON.parse(wrongKey.stdout)).toMatchObject({ ok: false, nodes: 3, failed: 1, results: [
      { home: alpha!.baseUrl, ok: true },
      { home: beta!.baseUrl, ok: false, status: 401, code: 'unauthorized' },
      { home: gamma!.baseUrl, ok: true },
    ] })

    setDelegates({ key: beta!.controlKey, token: beta!.wrongScopedToken })
    const refusal = { home: beta!.baseUrl, ok: false, code: 'owner-delegate-scope' }
    const failedInventory = await run(['inventory'])
    expect(failedInventory.code).toBe(1)
    expect(JSON.parse(failedInventory.stdout)).toMatchObject({ ok: false, nodes: 3, failed: 1, results: [
      { home: hosts[0]!.baseUrl, ok: true }, { ...refusal, status: 403 }, { home: hosts[2]!.baseUrl, ok: true },
    ] })
    const failedPlan = await run(['plan', plan])
    expect(failedPlan.code).toBe(1)
    expect(JSON.parse(failedPlan.stdout)).toMatchObject({ ok: false, plan, summary: {
      nodes: 3, answered: 2, failed: 1, blueprints: 2, threads: 2, awaitingDraft: 0, byState: { awaiting: 2 },
    }, nodes: [
      { home: hosts[0]!.baseUrl, ok: true, blueprints: [{ id: blueprintIds[0] }] },
      refusal,
      { home: hosts[2]!.baseUrl, ok: true, blueprints: [{ id: blueprintIds[1] }] },
    ] })
  }, 60_000)
})

describe('#903 Slice 5: real-host GET ?view=plan&id=<planId>', () => {
  it('eliminates 20-item truncation, shows awaiting-draft threads, and honors builder.read scope', async () => {
    const f = await boot()
    try {
      // 1. Thread 1 on plan-rollout: request + draft 1 blueprint (which will become older than the newest 20).
      const req1 = await (await f.api('POST', '/__dsh_a2a/superagent/builder', f.legacyToken, {
        action: 'request', builder: BUILDER_ID, scene: 'first rollout step', plan: 'plan-rollout', text: 'SECRET_PLAN_REQ_1',
      })).json() as Record<string, any>
      expect(req1.ok).toBe(true)
      const bpFirst = await f.tool('superagent_blueprint_propose', {
        summary: 'first rollout blueprint',
        ops: [{ op: 'session.seatName.set', params: { session: ROUTER_ID, name: 'seat-first' } }],
      })
      expect(bpFirst.ok).toBe(true)

      // 2. Draft 21 unrelated blueprints on another plan so bpFirst falls outside inventory's 20-item window.
      const reqOther = await (await f.api('POST', '/__dsh_a2a/superagent/builder', f.legacyToken, {
        action: 'request', builder: BUILDER_ID, scene: 'other work', plan: 'plan-noise', text: 'NOISE_REQ',
      })).json() as Record<string, any>
      expect(reqOther.ok).toBe(true)
      for (let i = 0; i < INVENTORY_VIEW_LIMIT + 1; i++) {
        const noise = await f.tool('superagent_blueprint_propose', {
          summary: `noise-${String(i)}`,
          ops: [{ op: 'session.seatName.set', params: { session: ROUTER_ID, name: `noise-${String(i)}` } }],
        })
        expect(noise.ok).toBe(true)
      }

      // 3. Thread 2 on plan-rollout: requested, NO blueprint drafted yet!
      const reqPending = await (await f.api('POST', '/__dsh_a2a/superagent/builder', f.legacyToken, {
        action: 'request', builder: BUILDER_ID, scene: 'second step awaiting draft', plan: 'plan-rollout', text: 'SECRET_PENDING_REQ',
      })).json() as Record<string, any>
      expect(reqPending.ok).toBe(true)

      // Confirm inventory really IS truncated to 20 and misses bpFirst.
      const inv = await (await f.api('GET', '/__dsh_a2a/superagent/builder?view=inventory', f.readScopedToken)).json() as Record<string, any>
      expect(inv.staffing.length).toBe(INVENTORY_VIEW_LIMIT)
      expect(inv.staffingTotal).toBe(INVENTORY_VIEW_LIMIT + 2)
      expect(inv.staffing.some((e: { id: string }) => e.id === bpFirst.id)).toBe(false)

      // Scoped delegate with builder.read succeeds on view=plan; wrong scope is refused 403.
      const refused = await f.api('GET', '/__dsh_a2a/superagent/builder?view=plan&id=plan-rollout', f.wrongScopedToken)
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ ok: false, code: 'owner-delegate-scope' })

      const res = await f.api('GET', '/__dsh_a2a/superagent/builder?view=plan&id=plan-rollout', f.readScopedToken)
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, any>
      expect(body.ok).toBe(true)
      expect(body.plan.totalEntries).toBe(INVENTORY_VIEW_LIMIT + 2)
      expect(body.plan.blueprints.map((b: { id: string }) => b.id)).toEqual([bpFirst.id])
      expect(body.plan.threads).toHaveLength(2)
      expect(body.plan.threads.find((t: { id: string }) => t.id === reqPending.id)).toMatchObject({
        id: reqPending.id, builder: BUILDER_ID, scene: 'second step awaiting draft', awaitingDraft: true, blueprints: [],
      })
      expect(body.plan.threads.find((t: { id: string }) => t.id === req1.id)).toMatchObject({
        id: req1.id, builder: BUILDER_ID, scene: 'first rollout step', awaitingDraft: false, blueprints: [bpFirst.id],
      })
      const rawBody = JSON.stringify(body)
      expect(rawBody).not.toContain('SECRET_PLAN_REQ_1')
      expect(rawBody).not.toContain('SECRET_PENDING_REQ')
      expect(rawBody).not.toContain('seat-first')

      // 4. Verify CLI collectPlan() uses plan-view in 1 request with ok:true, truncated:false.
      let fetches = 0
      const report = await collectPlan({
        bases: [f.baseUrl],
        plan: 'plan-rollout',
        path: '/__dsh_a2a/superagent/builder',
        read: async (path, base) => {
          fetches += 1
          const r = await fetch(`${base}${path}`, { headers: { 'x-api-key': f.controlKey, [OWNER_DELEGATE_HEADER]: f.readScopedToken } })
          const out = await r.json() as Record<string, any>
          return r.status >= 400 || out.ok !== true ? { ok: false, home: base, code: String(out.code ?? `http-${String(r.status)}`), error: String(out.error ?? '') } : { home: base, ...out, ok: true }
        },
      })
      expect(fetches).toBe(1)
      expect(report).toMatchObject({
        ok: true,
        plan: 'plan-rollout',
        summary: { nodes: 1, answered: 1, failed: 0, blueprints: 1, threads: 2, awaitingDraft: 1 },
      })
      expect(report.nodes[0]).toMatchObject({ source: 'plan-view', truncated: false, held: INVENTORY_VIEW_LIMIT + 2 })
    } finally {
      await f.dispose()
    }
  })
})
