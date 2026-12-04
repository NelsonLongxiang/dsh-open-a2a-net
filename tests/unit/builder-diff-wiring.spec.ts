// @vitest-environment node
/**
 * #968 I2 (#1040 review): the builder's "现在 / 改为" lines come from the host's real state. This drives the real
 * SuperagentTeams and CanvasStore through the same wiring the host uses (builderDiffWiring) and the real
 * registerBuilderTools, so a wrong reader shows up as a wrong "现在" line.
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { SuperagentTeams } from '../../src/superagent/host/teams.ts'
import { registerBuilderTools, type InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import { builderDiffWiring, hostDiffWiring } from '../../src/superagent/host/builder-diff-state.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
import { buildBlueprintView } from '../../src/superagent/host/builder-requests.ts'
import type { StaffingEntry } from '../../src/superagent/host/staffing.ts'

const B = 'session-builder-0000', R = 'session-r1', M1 = 'session-m1', M2 = 'session-m2', FREE = 'session-free', JOINED_FREE = 'session-jfree'
const yes = () => true

function host() {
  const home = mkdtempSync(join(tmpdir(), 'builder-diff-'))
  const canvas = new CanvasStore(join(home, 'a2a', 'canvas.json'))
  canvas.create('ops'); for (const id of [R, M1, M2]) canvas.addMember('ops', id)
  canvas.create('plain'); canvas.addMember('plain', FREE); canvas.addMember('plain', 'dsh/446ce672')
  const teams = new SuperagentTeams({
    canvasTeam: (name: string) => name === 'ops' ? { local: [R, M1, M2], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  } as never)
  const saved = teams.primary.saveSettings({
    canvas: 'ops', router: R, approvers: [M2], sources: { a2a: true }, progressOff: true, decisionPush: true, reviewer: 'market/0123456789abcdef',
    profiles: { [M1]: { role: '写文档', rules: [{ name: 'own-repo', text: '只接 acme/docs', enabled: true }] } },
  }, yes)
  expect(saved).toMatchObject({ ok: true })
  // JOINED_FREE is remembered as joined but is not loaded now; FREE is loaded and not joined.
  const joined = new JoinedSessions('')
  for (const id of [R, M1, M2, JOINED_FREE]) joined.add(id)
  const live = [FREE, R, M1, M2]
  const titles: Record<string, { title?: string; pinned: boolean }> = { [FREE]: { title: '旧标题', pinned: true } }
  const wiring = hostDiffWiring({
    teams,
    canvases: canvas,
    liveSessionIds: () => live,
    joined,
    titleOf: id => titles[id] ?? { pinned: false },
    seatNames: () => ({ [FREE]: '旧席名' }),
    nameOf: id => id === M2 ? '审批席' : id,
  })
  return { teams, canvas, wiring, joined }
}

function proposeTool(h: ReturnType<typeof host>) {
  const registered = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
  const ctx = { tools: { register: (def: { name: string }) => { registered.set(def.name, def as never); return () => {} } } }
  const inventory = (): InventoryInput => ({ teams: [], sessions: [], nameOf: id => id, presetOf: () => undefined, staffing: [] })
  const staffing = { submit: async (change: { id: string; ops: unknown[] }) => ({ ok: true, entry: { id: change.id, state: 'awaiting', cards: {}, steps: [] } }), get: () => undefined }
  registerBuilderTools(ctx as never, id => id === B, inventory, {
    staffing: () => staffing as never, personMessage: () => undefined, ...h.wiring,
  } as never)
  return async (ops: unknown[]): Promise<string[]> => {
    const out = await registered.get('superagent_blueprint_propose')!.execute({ summary: 's', ops }, { agent: { id: B } })
    expect(out).toMatchObject({ ok: true })
    return String(out.diff).split('\n')
  }
}

describe('the builder\'s diff reads the host\'s real state (#968 I2, #1040 review)', () => {
  it('approvers, A2A settings, member rules, canvases and session state come from the real teams and canvas store', async () => {
    const h = host()
    const propose = proposeTool(h)
    const text = (await propose([
      { op: 'team.approvers.set', params: { team: 'primary', approvers: [R] } },
      { op: 'team.settings.set', params: { team: 'primary', sources: { a2a: false }, reviewer: null } },
      { op: 'team.rules.set', params: { team: 'primary', scope: `member:${M1}`, value: [{ name: 'own-repo', text: '接全部仓库' }] } },
      { op: 'canvas.member.remove', params: { canvas: 'plain', member: FREE } },
      { op: 'canvas.create', params: { canvas: 'ops' } },
      { op: 'session.join', params: { session: JOINED_FREE } },
      { op: 'session.join', params: { session: FREE } },
      { op: 'session.title.set', params: { session: FREE, title: '新标题' } },
      { op: 'session.seatName.set', params: { session: FREE, name: '新席名' } },
    ])).join('\n')
    expect(text).toContain(`现在：${M2}（审批席）`)
    expect(text).toContain('现在：sources = {"a2a":true}；reviewer = "market/0123456789abcdef"')
    expect(text).toContain('现在：「own-repo」只接 acme/docs')
    expect(text).toContain(`现在：${FREE}、dsh/446ce672\n   改为：dsh/446ce672`)
    // The team canvas is not a plain canvas: the diff must not call it one that exists.
    expect(text).toContain('现在：（不存在）')
    expect(text).toContain('现在：已入网')
    expect(text).toContain('现在：未入网')
    expect(text).toContain('现在：「旧标题」（已固定）')
    expect(text).toContain('现在：「旧席名」')
  })

  it('a session that is joined but not loaded reads as joined; a member rule is read by its seat id as well as its session', async () => {
    const h = host()
    const propose = proposeTool(h)
    const seat = h.teams.primary.named.seatIdOf(M1)
    expect(seat, 'the saved team gives its member a seat').toBeDefined()
    const text = (await propose([
      { op: 'session.join', params: { session: JOINED_FREE } },
      { op: 'team.rules.set', params: { team: 'primary', scope: `member:${seat!}`, value: [{ name: 'own-repo', text: '接全部仓库' }] } },
    ])).join('\n')
    expect(text).toContain('现在：已入网')
    expect(text).toContain('现在：「own-repo」只接 acme/docs')
  })

  it('an unset A2A source reads as false, not as an empty object', () => {
    const wiring = builderDiffWiring({
      teamOf: () => ({ settings: { canvas: 'x', rules: [], dispatch: '', sources: {}, members: [], profiles: {} }, named: { seatIdOf: () => undefined } }),
      teamCanvasNames: () => [], canvasNames: () => [], canvasMembers: () => [], sessionIds: () => [], joined: () => false,
      titleOf: () => ({ pinned: false }), seatNameOf: () => undefined, nameOf: id => id,
    })
    expect(wiring.teamRules('t')!.settings!.sources).toEqual({ a2a: false })
  })

  it('the owner\'s blueprint page is built from the same wiring and shows the same current values', () => {
    const h = host()
    const entry = { id: 'bp-1', state: 'awaiting', source: 'owner-local', summary: 's', hash: 'h', at: new Date().toISOString(), by: { session: B }, cards: {}, steps: [], ops: [
      { op: 'team.approvers.set', params: { team: 'primary', approvers: [R] } },
      { op: 'canvas.member.remove', params: { canvas: 'plain', member: FREE } },
      { op: 'session.join', params: { session: JOINED_FREE } },
    ] } as unknown as StaffingEntry
    const view = buildBlueprintView(entry, { teamRules: h.wiring.teamRules, diffContext: h.wiring.diffContext(), ruleRevision: () => 0, review: undefined, thread: undefined, nowMs: Date.now() })
    const text = view.diff.join('\n')
    expect(text).toContain(`现在：${M2}（审批席）`)
    expect(text).toContain(`现在：${FREE}、dsh/446ce672`)
    expect(text).toContain('现在：已入网')
  })
})
