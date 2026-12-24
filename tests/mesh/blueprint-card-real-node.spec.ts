// @vitest-environment node
/**
 * #903 P1 (on top of #1116): the blueprint card against a REAL node. #1116 unit-tested the rule-revision and expiry
 * refusals with hand-written validity objects and a literal 72, and its host spec swapped the whole cards object for
 * fakes. Nothing walked the wiring in src/index.ts: the `primary` -> "" team mapping of ruleRevision, the TTL derived
 * from BLUEPRINT_REVIEW_TTL_MS, and the real evaluateBlueprintValidity. These cases boot the node through apply() and
 * drive every step over its real routes, so a change to that wiring fails here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return {
    ...actual,
    ensureTeamYglHome: async () => 'present',
    ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }),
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
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { BUILDER_PRESET, MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { BLUEPRINT_APPROVE, BLUEPRINT_DECLINE } from '../../src/superagent/host/blueprint-card.ts'
import { BLUEPRINT_REVIEW_TTL_MS } from '../../src/superagent/host/builder-requests.ts'
import { StaffingExecutor } from '../../src/superagent/host/staffing.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome, warned } from './harness.ts'

const CONTROL_KEY = 'p1-real-node-control-key'
const BUILDER_ID = 'session-b0000000bbbb0001'
const ROUTER_ID = 'session-a0000000aaaa0001'
const MEMBER_ID = 'session-c0000000cccc0001'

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

class MockTitles extends Service {
  entries = new Map<string, { title: string; source: { kind: string } }>()
  constructor(ctx: Context) { super(ctx, 'sessionTitle') }
  get(session: { id: unknown }): { title: string; source: { kind: string } } | undefined { return this.entries.get(String(session.id)) }
}

interface TestAgent extends Agent { received: unknown[]; events: unknown[] }

function makeAgent(id: string, name: string): TestAgent {
  const events: unknown[] = []; const received: unknown[] = []
  return {
    id: SessionId(id), ctx: { sessionId: id }, status: 'idle', session: { id: SessionId(id), events, title: name }, events, received,
    followup(message: Record<string, unknown>): void { received.push(message); events.push({ type: 'user/message', time: Date.now(), data: message }) },
    steer(message: Record<string, unknown>): void { received.push(message); events.push({ type: 'user/message', time: Date.now(), data: message }) },
  } as unknown as TestAgent
}


/** Boot the node through the plugin's own apply(): the blueprint-card wiring in src/index.ts is the one under test. */
/**
 * Boot the node. Pass a node that was stopped to boot it again on the same home: what was persisted is read back at
 * start, as after a restart, and the same delegate token is still the requester.
 */
async function bootRealNode(reuse?: { home: string; delegate: ReturnType<typeof issueOwnerDelegate> }) {
  const home = reuse?.home ?? tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let seq = 0
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, v: string) => writeFileSync(p, v),
    random: () => { const id = `del-${++seq}`; return { token: `dshod_p1_${'k'.repeat(36)}_${seq}`, id } },
    now: () => new Date(),
  }
  const delegate = reuse?.delegate ?? issueOwnerDelegate(storePath, 'Orchestrator', 7, io)
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockTitles)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  const builder = makeAgent(BUILDER_ID, 'Team Builder'), router = makeAgent(ROUTER_ID, 'Router One'), member = makeAgent(MEMBER_ID, 'Member One')
  for (const [a, p] of [[builder, BUILDER_PRESET], [router, ROUTER_PRESET], [member, MEMBER_PRESET]] as const) {
    agents.map.set(String(a.id), a)
    presets.presets.set((a as unknown as { ctx: unknown }).ctx, p)
  }
  apply(ctx, {
    apiKey: CONTROL_KEY, session: 'p1-real-node-host', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true,
    cardTtlMs: 172_800_000, agentName: 'p1-real-node-host', peers: [], delegates: [], sessionNodes: true,
    dshHome: home, superagent: true,
  } as unknown as Config)
  for (const a of [builder, router, member]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const base = `http://127.0.0.1:${port}`
  for (const id of [BUILDER_ID, ROUTER_ID, MEMBER_ID]) {
    await fetch(`${base}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' }, body: JSON.stringify({ id }) })
  }
  const call = (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, any> }
  }
  // The browser owner: the control key and the browser login, and no delegate token. Only this face may change rules or approve.
  const asOwner = call({ ...mockGuiLogin() })
  // A delegate: the request side of a card, and never enough to approve one.
  const asDelegate = call({ 'x-dsh-owner-delegate': delegate.token })
  return { home, base, asOwner, asDelegate, delegate, ctx }
}

type Node = Awaited<ReturnType<typeof bootRealNode>>

const RULES_V1 = [{ name: 'intake', text: 'take ops tickets in order', enabled: true }]
const RULES_V2 = [{ name: 'intake', text: 'take ops tickets newest first', enabled: true }]

/**
 * A canvas team with the router session on it (the canvas route, as the owner composes it), then bound as the superagent
 * team with its rules by the browser owner over the real settings route. Both steps assert ok, not only the status.
 */
async function makeTeam(n: Node) {
  for (const body of [{ action: 'create', name: 'team' }, { action: 'add-member', name: 'team', id: ROUTER_ID }]) {
    const made = await n.asOwner('POST', '/__dsh_a2a/canvas', body)
    expect(made.body.ok, JSON.stringify(body) + ' -> ' + JSON.stringify(made.body)).not.toBe(false)
  }
  const saved = await n.asOwner('POST', '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: ROUTER_ID, sources: { a2a: true }, rules: RULES_V1 } })
  expect(saved.body.ok, JSON.stringify(saved.body)).toBe(true)
  return saved.body
}

/** The browser owner rewrites the team rules over the real settings route: the one path that moves the `team` revision. */
async function changeRules(n: Node, rules: typeof RULES_V1) {
  const saved = await n.asOwner('POST', '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: ROUTER_ID, sources: { a2a: true }, rules } })
  expect(saved.body.ok, JSON.stringify(saved.body)).toBe(true)
  return saved.body
}

/**
 * The revision of a rule scope as the node really records it. RuleChanges writes nothing until the first change, so no
 * file means revision 0; a file that is there but malformed is an error, never a silent 0.
 */
function revisionOnDisk(n: Node, scope: string): number {
  const file = join(n.home, 'a2a', 'superagent', 'rule-changes.json')
  if (!existsSync(file)) return 0
  const state = JSON.parse(readFileSync(file, 'utf8')) as { revisions?: unknown }
  if (state.revisions === null || typeof state.revisions !== 'object') throw new Error(`no revisions in ${file}`)
  return (state.revisions as Record<string, number>)[scope] ?? 0
}

const cards = async (n: Node) => (await n.asOwner('GET', '/__dsh_a2a/superagent/decisions')).body.decisions as Array<Record<string, any>>
/**
 * The P0 blueprint card of one blueprint. A blueprint that touches an existing team also raises a `staffing` confirmation
 * card with the same `by`, so the source is part of the lookup.
 */
const cardOf = async (n: Node, blueprint: string) => (await cards(n)).find(c => c.by === blueprint && c.source === 'blueprint')


const BUILDER_ROUTE = '/__dsh_a2a/superagent/builder'

/** Run a builder tool as the builder session would: the real tool, the real registry. */
async function tool(n: Node, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const agent = (n.ctx.get('agents') as unknown as ManyAgents).map.get(BUILDER_ID)!
  return await (n.ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent } as never)) as Record<string, any>
}

/**
 * A blueprint a delegate asked for, with a pass review and therefore a card — every step over a real route or a real tool.
 */
async function draftWithCard(n: Node, tag: string) {
  const made = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'request', builder: BUILDER_ID, scene: `p1-${tag}`, text: `Create the ${tag} team` })
  expect(made.body, JSON.stringify(made.body)).toMatchObject({ ok: true })
  const proposed = await tool(n, 'superagent_blueprint_propose', { summary: `${tag} team`, ops: [{ op: 'team.create', params: { canvas: `ops-${tag}`, router: ROUTER_ID } }] })
  expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
  const id = String(proposed.id)
  const view = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`)
  const sha = String(view.body.blueprint.sha256)
  const pass = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'review', blueprint: id, sha256: sha, verdict: 'pass', notes: 'checked' })
  expect(pass.body, JSON.stringify(pass.body)).toMatchObject({ ok: true })
  return { id, sha, raised: pass.body.p0Card as { ok: true; card: string } | { ok: false; code: string; error: string } }
}

/**
 * Move a blueprint's recorded time back, in the file the staffing executor persists: the honest way to make it older
 * than the review window on a real node, whose clock cannot be moved.
 */
function ageBlueprint(n: Node, blueprint: string, hours: number): void {
  const file = join(n.home, 'a2a', 'superagent', 'staffing.json')
  const store = JSON.parse(readFileSync(file, 'utf8')) as { entries: Array<Record<string, any>> }
  const entry = store.entries.find(e => e.id === blueprint)
  if (entry === undefined) throw new Error('no entry ' + blueprint + ' in ' + file)
  const was = Date.parse(String(entry.at))
  entry.at = new Date(was - hours * 3_600_000).toISOString()
  writeFileSync(file, JSON.stringify({ entries: store.entries }))
}
const approve = (n: Node, card: string, option: string) => n.asOwner('POST', '/__dsh_a2a/superagent/decisions', { id: card, how: 'choose', option, note: 'owner' })

describe('#903 P1 blueprint card on a real node', () => {
  it('withdrawing the blueprint takes its card off the owner\'s desk at once; a late approval of the old card id is refused', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftWithCard(n, 'wd')
      expect(d.raised, JSON.stringify(d.raised)).toMatchObject({ ok: true })
      const cardId = (d.raised as { card: string }).card
      expect(await cardOf(n, d.id)).toMatchObject({ id: cardId, source: 'blueprint', level: 'P0' })

      const wd = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'withdraw', blueprint: d.id, reason: 'no longer needed' })
      expect(wd.body, JSON.stringify(wd.body)).toMatchObject({ ok: true, state: 'withdrawn' })

      // The card is gone now, not when the owner next looks at it.
      expect(await cardOf(n, d.id)).toBeUndefined()
      expect((await cards(n)).some(c => c.id === cardId)).toBe(false)
      // The ledger says why, so a later look does not read it as a card still waiting.
      const ledger = JSON.parse(readFileSync(join(n.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }
      expect(ledger.rows.find(r => r.blueprint === d.id)).toMatchObject({ state: 'superseded' })

      // An approval that was already on its way (the old card id) changes nothing and runs nothing.
      const late = await approve(n, cardId, BLUEPRINT_APPROVE)
      expect(late.body.ok).toBe(false)
      const entry = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(entry.body.blueprint.state).toBe('withdrawn')
    } finally { await n.ctx.fiber.dispose() }
  })

  it('a new review of the same blueprint takes the old card off the owner\'s desk at once: one card stands, and a late approval of the old card id is refused (#903 gap 2)', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftWithCard(n, 'sup')
      expect(d.raised, JSON.stringify(d.raised)).toMatchObject({ ok: true })
      const oldCard = (d.raised as { card: string }).card
      expect(await cardOf(n, d.id)).toMatchObject({ id: oldCard })
      // the reviewer looks again: a pass at a later time raises a card for that review
      await new Promise(resolve => setTimeout(resolve, 20))
      const again = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'review', blueprint: d.id, sha256: d.sha, verdict: 'pass', notes: 'checked again' })
      expect(again.body, JSON.stringify(again.body)).toMatchObject({ ok: true })
      const newCard = (again.body.p0Card as { ok: boolean; card?: string; superseded?: string })
      expect(newCard, JSON.stringify(newCard)).toMatchObject({ ok: true, superseded: oldCard })
      expect(newCard.card).not.toBe(oldCard)
      // the same content hash asks the same question: the new card is a fresh one, not the old card handed back
      expect(await cardOf(n, d.id)).toMatchObject({ id: newCard.card })
      // one open card of this blueprint on the desk: the new one
      const blueprintCards = (await cards(n)).filter(c => c.by === d.id && c.source === 'blueprint')
      expect(blueprintCards.map(c => c.id)).toEqual([newCard.card])
      expect((await cards(n)).some(c => c.id === oldCard)).toBe(false)
      const ledger = JSON.parse(readFileSync(join(n.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }
      // the ledger keeps one row per blueprint, and it is the new card's, open
      expect(ledger.rows.filter(r => r.blueprint === d.id)).toEqual([expect.objectContaining({ card: newCard.card, state: 'open' })])
      // an approval of the old card id changes nothing and runs nothing
      const late = await approve(n, oldCard, BLUEPRINT_APPROVE)
      expect(late.body.ok).toBe(false)
      const entry = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(entry.body.blueprint.state).toBe('awaiting')
    } finally { await n.ctx.fiber.dispose() }
  })

  it('a blueprint that sets the PRIMARY team rules records its rule base, and is stale once the owner changes those rules', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      expect(revisionOnDisk(n, 'team')).toBe(1)
      // A delegate asks, and the builder drafts a change to the primary team's rules (that team is named `primary`).
      const made = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'request', builder: BUILDER_ID, scene: 'p1-rules', text: 'Tighten intake' })
      expect(made.body, JSON.stringify(made.body)).toMatchObject({ ok: true })
      const proposed = await tool(n, 'superagent_blueprint_propose', { summary: 'tighten intake', ops: [{ op: 'team.rules.set', params: { team: 'primary', scope: 'team', value: [{ name: 'intake', text: 'take only ops tickets', enabled: true }] } }] })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const id = String(proposed.id)
      const view = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`)
      // The view does not project `bases`; what matters is that validity, computed through the REAL ruleRevision
      // wiring (which maps `primary` to the primary team), sees the rule set as it stands.
      expect(view.body.blueprint.validity).toEqual({ valid: true, expired: false, staleRules: [], reasons: [] })
      const sha = String(view.body.blueprint.sha256)
      const pass = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'review', blueprint: id, sha256: sha, verdict: 'pass', notes: 'checked' })
      expect(pass.body.p0Card, JSON.stringify(pass.body)).toMatchObject({ ok: true })
      const cardId = String(pass.body.p0Card.card)
      const raised = await cardOf(n, id)
      expect(raised).toMatchObject({ id: cardId, source: 'blueprint' })
      // The card names the rule set with the revision it was drafted against.
      expect(String(raised?.reason)).toContain('primary|team r1')

      // The owner changes those very rules: the revision moves on the real node.
      await changeRules(n, RULES_V2)
      expect(revisionOnDisk(n, 'team')).toBe(2)
      // Through the real wiring the blueprint is now behind its rule base: validity names the set and both revisions.
      const staleView = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`)
      expect(staleView.body.blueprint.validity).toMatchObject({ valid: false, expired: false, staleRules: ['primary|team (r1 -> r2)'] })

      // So the approval is refused as stale-rules, nothing runs, and the blueprint is still awaiting.
      const ap = await approve(n, cardId, BLUEPRINT_APPROVE)
      expect(ap.body, JSON.stringify(ap.body)).toMatchObject({ ok: false, code: 'stale-rules' })
      const after = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`)
      expect(after.body.blueprint.state).toBe('awaiting')
      const ledger = JSON.parse(readFileSync(join(n.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }
      expect(ledger.rows.find(r => r.blueprint === id)).toMatchObject({ state: 'superseded', note: 'stale-rules' })
    } finally { await n.ctx.fiber.dispose() }
  })

  it('a blueprint older than the review window is expired on the real node: the card says 72 hours, and an approval is refused as expired', async () => {
    const n = await bootRealNode()
    // The node that is running now: disposed in the end, whichever one that is.
    let current = n
    try {
      await makeTeam(n)
      const d = await draftWithCard(n, 'ttl')
      expect(d.raised, JSON.stringify(d.raised)).toMatchObject({ ok: true })
      const cardId = (d.raised as { card: string }).card
      // The one source of the window: the constant, shown to the owner in hours and used by the check in milliseconds.
      expect(BLUEPRINT_REVIEW_TTL_MS).toBe(72 * 3_600_000)
      expect(String((await cardOf(n, d.id))?.reason)).toContain(`超过 ${String(BLUEPRINT_REVIEW_TTL_MS / 3_600_000)} 小时`)
      const fresh = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(fresh.body.blueprint.validity).toEqual({ valid: true, expired: false, staleRules: [], reasons: [] })

      // 73 hours pass. The node's clock cannot be moved, and the executor reads its entries at start only, so the
      // blueprint's recorded time moves back on disk and the node is restarted on the same home — as after a restart.
      await n.ctx.fiber.dispose()
      ageBlueprint(n, d.id, 73)
      const n2 = await bootRealNode({ home: n.home, delegate: n.delegate })
      current = n2
      const old = await n2.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(old.body.blueprint.validity).toMatchObject({ valid: false, expired: true, staleRules: [] })
      expect(old.body.blueprint.validity.reasons.join('; ')).toContain('expired after 72h')

      // So the approval is refused as expired, nothing runs, and the card is void with that reason.
      const ap = await approve(n2, cardId, BLUEPRINT_APPROVE)
      expect(ap.body, JSON.stringify(ap.body)).toMatchObject({ ok: false, code: 'expired' })
      const after = await n2.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(after.body.blueprint.state).toBe('awaiting')
      const ledger = JSON.parse(readFileSync(join(n2.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }
      expect(ledger.rows.find(r => r.blueprint === d.id)).toMatchObject({ state: 'superseded', note: 'expired' })
    } finally { await current.ctx.fiber.dispose() }
  })

  it('the builder withdrawing its own blueprint through its tool takes the card off the owner\'s desk too — the linkage is not the HTTP route\'s alone', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftWithCard(n, 'tool')
      expect(d.raised, JSON.stringify(d.raised)).toMatchObject({ ok: true })
      const cardId = (d.raised as { card: string }).card
      expect(await cardOf(n, d.id)).toMatchObject({ id: cardId })

      // The builder session calls its own withdraw tool. No HTTP withdraw route is involved.
      const out = await tool(n, 'superagent_blueprint_withdraw', { id: d.id })
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true })

      expect(await cardOf(n, d.id)).toBeUndefined()
      expect((await cards(n)).some(c => c.id === cardId)).toBe(false)
      const ledger = JSON.parse(readFileSync(join(n.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }
      expect(ledger.rows.find(r => r.blueprint === d.id)).toMatchObject({ state: 'superseded' })
      const view = await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${d.id}`)
      expect(view.body.blueprint.state).toBe('withdrawn')
    } finally { await n.ctx.fiber.dispose() }
  })
})

describe('#903 (3): one approval of the P0 card also gives the touched teams\' confirmation', () => {
  const DECISIONS = '/__dsh_a2a/superagent/decisions'
  /** A delegate's change to an existing team's rules, reviewed pass: a team confirmation card and the P0 card both exist. */
  async function draftRules(n: Node, tag: string) {
    const made = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'request', builder: BUILDER_ID, scene: tag, text: 'tighten intake' })
    expect(made.body, JSON.stringify(made.body)).toMatchObject({ ok: true })
    const proposed = await tool(n, 'superagent_blueprint_propose', { summary: tag, ops: [{ op: 'team.rules.set', params: { team: 'primary', scope: 'team', value: RULES_V2 } }] })
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
    expect(String(proposed.next)).toContain('primary')
    const id = String(proposed.id)
    const sha = String((await n.asDelegate('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`)).body.blueprint.sha256)
    const pass = await n.asDelegate('POST', BUILDER_ROUTE, { action: 'review', blueprint: id, sha256: sha, verdict: 'pass', notes: 'checked' })
    expect(pass.body.p0Card, JSON.stringify(pass.body)).toMatchObject({ ok: true })
    const team = (await cards(n)).find(c => c.by === id && c.source === 'staffing')
    expect(team).toBeDefined()
    return { id, p0: String(pass.body.p0Card.card), team: String(team!.id) }
  }
  const stored = (n: Node, id: string) => (JSON.parse(readFileSync(join(n.home, 'a2a', 'superagent', 'staffing.json'), 'utf8')) as { entries: Array<Record<string, any>> }).entries.find(e => e.id === id)!
  const ledgerRow = (n: Node, id: string) => (JSON.parse(readFileSync(join(n.home, 'a2a', 'blueprint-cards.json'), 'utf8')) as { rows: Array<Record<string, any>> }).rows.find(r => r.blueprint === id)!
  const desk = async (n: Node, id: string) => (await cards(n)).filter(c => c.by === id).map(c => String(c.source)).sort()
  const rulesText = (n: Node) => readFileSync(join(n.home, 'a2a', 'superagent', 'rule-changes.json'), 'utf8')
  const rulesMoved = (n: Node) => revisionOnDisk(n, 'team')
  const decide = (n: Node, card: string, option: string) => n.asOwner('POST', DECISIONS, { id: card, how: 'choose', option })

  it('the card says which teams it covers; the one approval runs the change at once and takes the team card back', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const before = rulesMoved(n)
      const d = await draftRules(n, 'cover')
      expect(await desk(n, d.id)).toEqual(['blueprint', 'staffing'])
      const reason = String((await cardOf(n, d.id))?.reason)
      expect(reason).toContain('批准本卡同时代替这些团队的确认卡')
      expect(reason).toContain('- primary：team.rules.set')

      expect((await approve(n, d.p0, BLUEPRINT_APPROVE)).body).toMatchObject({ ok: true, approved: true })
      await vi.waitFor(() => { expect(ledgerRow(n, d.id)).toMatchObject({ state: 'done', note: 'done', covers: ['primary'] }) })
      expect(stored(n, d.id)).toMatchObject({ state: 'done', cards: { primary: { state: 'confirmed', via: expect.stringContaining(d.p0) } } })
      expect(rulesMoved(n)).toBe(before + 1)
      expect(rulesText(n)).toContain(d.id)
      expect(await desk(n, d.id)).toEqual([])
      // The team card is gone, so a late click on it changes nothing.
      expect((await decide(n, d.team, '不执行')).body.ok).toBe(false)
      expect(stored(n, d.id).state).toBe('done')
    } finally { await n.ctx.fiber.dispose() }
  })

  it('after the 72 hours nothing runs: the approval is refused, and confirming the team card afterwards runs nothing either', async () => {
    const n = await bootRealNode()
    let current = n
    try {
      await makeTeam(n)
      const before = rulesMoved(n)
      const d = await draftRules(n, 'late')
      await n.ctx.fiber.dispose()
      ageBlueprint(n, d.id, 73)
      const n2 = await bootRealNode({ home: n.home, delegate: n.delegate })
      current = n2
      expect((await approve(n2, d.p0, BLUEPRINT_APPROVE)).body).toMatchObject({ ok: false, code: 'expired' })
      expect((await decide(n2, d.team, '确认执行')).body).toMatchObject({ ok: true, confirmed: true })
      expect(stored(n2, d.id)).toMatchObject({ state: 'awaiting' })
      expect(stored(n2, d.id).agreed).toBeUndefined()
      expect(rulesMoved(n2)).toBe(before)
    } finally { await current.ctx.fiber.dispose() }
  })

  it('declining the P0 card runs nothing and leaves the team card; withdrawing then takes it back', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftRules(n, 'no')
      expect((await approve(n, d.p0, BLUEPRINT_DECLINE)).body).toMatchObject({ ok: true, approved: false })
      expect(stored(n, d.id).state).toBe('awaiting')
      expect(await desk(n, d.id)).toEqual(['staffing'])
      expect((await n.asDelegate('POST', BUILDER_ROUTE, { action: 'withdraw', blueprint: d.id })).body).toMatchObject({ ok: true, state: 'withdrawn' })
      expect(await desk(n, d.id)).toEqual([])
    } finally { await n.ctx.fiber.dispose() }
  })

  it('a team card refused while the P0 card is open takes the P0 card off the desk', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftRules(n, 'refused')
      expect((await decide(n, d.team, '不执行')).body).toMatchObject({ ok: true, confirmed: false })
      await vi.waitFor(async () => { expect(await desk(n, d.id)).toEqual([]) })
      expect(ledgerRow(n, d.id)).toMatchObject({ state: 'superseded', note: 'the blueprint is refused' })
      expect((await approve(n, d.p0, BLUEPRINT_APPROVE)).body.ok).toBe(false)
      expect(stored(n, d.id).state).toBe('refused')
    } finally { await n.ctx.fiber.dispose() }
  })

  it('a decided team card that cannot be acted on is a line in the log', async () => {
    const n = await bootRealNode()
    try {
      await makeTeam(n)
      const d = await draftRules(n, 'stuck'), lines = warned(n.ctx)
      vi.spyOn(StaffingExecutor.prototype, 'cardDecided').mockRejectedValueOnce(new Error('disk full'))
      expect((await decide(n, d.team, '不执行')).body).toMatchObject({ ok: true, confirmed: false })
      await vi.waitFor(() => { expect(lines).toEqual([expect.stringMatching(/^superagent: acting on a decided staffing card failed: Error: disk full\n +at /)]) })
    } finally { vi.restoreAllMocks(); await n.ctx.fiber.dispose() }
  })

  it('a card raised before it listed any team covers none: the approval waits for the team card, as it did', async () => {
    const n = await bootRealNode()
    let current = n
    try {
      await makeTeam(n)
      const d = await draftRules(n, 'old')
      await n.ctx.fiber.dispose()
      const file = join(n.home, 'a2a', 'blueprint-cards.json')
      const ledger = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<Record<string, any>> }
      for (const row of ledger.rows) delete row.covers
      writeFileSync(file, JSON.stringify(ledger))
      const n2 = await bootRealNode({ home: n.home, delegate: n.delegate })
      current = n2
      expect((await approve(n2, d.p0, BLUEPRINT_APPROVE)).body).toMatchObject({ ok: true, approved: true })
      await vi.waitFor(() => { expect(ledgerRow(n2, d.id)).toMatchObject({ state: 'done', note: 'awaiting' }) })
      expect(stored(n2, d.id)).toMatchObject({ state: 'awaiting', cards: { primary: { state: 'open' } } })
      expect(await desk(n2, d.id)).toEqual(['staffing'])
    } finally { await current.ctx.fiber.dispose() }
  })
})
