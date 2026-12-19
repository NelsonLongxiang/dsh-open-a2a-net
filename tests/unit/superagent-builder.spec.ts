// @vitest-environment node
/**
 * docs/design/superagent-builder.md BS1 (TB1, TB2, TB5): the team builder reads and advises. Its guard list, an inventory that
 * never carries #626 W3's fields, rule templates distilled from running teams, and a preset with no shell and no writes.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { blueprintDiff, orgInventory, registerBuilderIssueTools, type DiffContext, type DiffTeamState, type InventoryTeam } from '../../src/superagent/host/builder-tools.ts'
import { BUILDER_PRESET, BUILDER_TOOLS, memberBoundary, roleToolRefusal } from '../../src/superagent/host/role-tools.ts'
import { RULE_TEMPLATES } from '../../src/superagent/host/rule-templates.ts'

const R = 'session-r0000000', M = 'session-m0000000', O = 'session-o0000000', FREE = 'session-f0000000', JOINED = 'session-j0000000'

describe('the builder\'s guard', () => {
  it('reads and proposes only: its list, nothing that writes or leaves', () => {
    for (const name of ['superagent_org_read', 'superagent_rule_templates', 'read', 'glob', 'grep', 'a2a_whoami']) expect(roleToolRefusal('builder', name), name).toBeUndefined()
    for (const name of ['bash', 'write', 'edit', 'a2a_route', 'subagent', 'superagent_route', 'a2a_ticket_report', 'mcp__ygl__write', 'web_fetch']) expect(roleToolRefusal('builder', name), name).toMatch(/team builder only reads/)
    expect(BUILDER_TOOLS).not.toContain('bash')
  })

  it('its tools are no other role\'s: a member and the router are refused them', () => {
    expect(memberBoundary('member', 'superagent_org_read')).toBe(true)
    expect(roleToolRefusal('router', 'superagent_rule_templates')).toMatch(/router acts only/)
  })
})

describe('#791: the builder checks itself and files issues through the owner', () => {
  it('reads the network without sending, and its issue tools are no other role\'s', () => {
    for (const name of ['a2a_status', 'a2a_tasks', 'a2a_teams', 'superagent_issue_propose', 'superagent_issue_file']) expect(roleToolRefusal('builder', name), name).toBeUndefined()
    for (const name of ['a2a_route', 'a2a_report', 'a2a_file_send', 'a2a_team_join', 'bash']) expect(roleToolRefusal('builder', name), name).toMatch(/team builder only reads/)
    for (const name of ['superagent_issue_propose', 'superagent_issue_file']) {
      expect(memberBoundary('member', name), name).toBe(true)
      expect(memberBoundary('observer', name), name).toBe(true)
      expect(roleToolRefusal('router', name), name).toMatch(/router acts only/)
    }
  })

  const B = 'session-builder-0000'
  function tools(person: { id: string; atMs: number; text: string } | undefined, options: { repos?: string[]; gh?: (args: string[]) => Promise<string> } = {}) {
    const registered = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
    const ctx = { tools: { register: (def: { name: string }) => { registered.set(def.name, def as never); return () => {} } } }
    const calls: string[][] = []
    let clock = 1_000
    const issues = registerBuilderIssueTools(ctx as never, id => id === B, {
      gh: options.gh ?? (async args => { calls.push(args); return JSON.stringify({ number: 42, html_url: 'https://github.com/acme/docs/issues/42' }) }),
      repos: () => options.repos ?? ['acme/docs'], personMessage: () => person, now: () => clock,
    })
    const call = (name: string, args: unknown, as = B) => registered.get(name)!.execute(args, { agent: { id: as } })
    return { call, calls, draftOpen: issues.draftOpen, tick: (ms: number) => { clock += ms } }
  }
  const draft = { repo: 'acme/docs', title: '组队后成员收不到派单', body: '复现：……；期望：……' }

  it('propose sends nothing; file waits for the owner\'s own message newer than the draft, then files once', async () => {
    const early = tools({ id: 'm-0', atMs: 500, text: '好' })
    const p = await early.call('superagent_issue_propose', draft)
    expect(p).toMatchObject({ ok: true, repo: 'acme/docs', title: draft.title })
    expect(early.calls).toEqual([])
    expect(await early.call('superagent_issue_file', { id: p.id })).toMatchObject({ ok: false, code: 'not-yet' })
    expect(early.calls).toEqual([])
    const none = tools(undefined)
    const q = await none.call('superagent_issue_propose', draft)
    expect(await none.call('superagent_issue_file', { id: q.id })).toMatchObject({ ok: false, code: 'not-the-owner' })

    const agreed = tools({ id: 'm-1', atMs: 2_000, text: '提吧' })
    const r = await agreed.call('superagent_issue_propose', draft)
    // #967: a draft is open until it is filed; an unknown one never is.
    expect([agreed.draftOpen(String(r.id)), agreed.draftOpen('is-unknown')]).toEqual([true, false])
    const filed = await agreed.call('superagent_issue_file', { id: r.id })
    expect(filed).toMatchObject({ ok: true, filed: { number: 42, url: 'https://github.com/acme/docs/issues/42' } })
    expect(agreed.draftOpen(String(r.id))).toBe(false)
    expect(agreed.calls).toHaveLength(1)
    expect(agreed.calls[0]!.slice(0, 4)).toEqual(['api', '-X', 'POST', 'repos/acme/docs/issues'])
    expect(agreed.calls[0]).toContain(`title=${draft.title}`)
    // -f is gh's raw field: a body starting with @ is text, never a file to read.
    expect(agreed.calls[0]!.filter(a => a === '-F')).toEqual([])
    expect(await agreed.call('superagent_issue_file', { id: r.id })).toMatchObject({ ok: true, already: true })
    expect(agreed.calls).toHaveLength(1)
  })

  it('only configured repositories; other sessions cannot propose or file a builder\'s draft; gh failure keeps the draft', async () => {
    const t = tools({ id: 'm-1', atMs: 2_000, text: '好' })
    expect(await t.call('superagent_issue_propose', { ...draft, repo: 'evil/repo' })).toMatchObject({ ok: false, code: 'repo' })
    expect(await t.call('superagent_issue_propose', { ...draft, repo: '../x' })).toMatchObject({ ok: false, code: 'repo' })
    expect(await tools(undefined, { repos: [] }).call('superagent_issue_propose', draft)).toMatchObject({ ok: false, code: 'repo', error: expect.stringContaining('no team') })
    expect(await t.call('superagent_issue_propose', draft, 'session-other-0000')).toMatchObject({ ok: false, code: 'not-builder' })
    const p = await t.call('superagent_issue_propose', draft)
    expect(await t.call('superagent_issue_file', { id: p.id }, 'session-other-0000')).toMatchObject({ ok: false, code: 'not-builder' })

    let fail = true
    const flaky = tools({ id: 'm-1', atMs: 2_000, text: '好' }, { gh: async () => { if (fail) throw Error('HTTP 502\ndetail'); return JSON.stringify({ number: 7, html_url: 'u' }) } })
    const d = await flaky.call('superagent_issue_propose', draft)
    expect(await flaky.call('superagent_issue_file', { id: d.id })).toMatchObject({ ok: false, code: 'gh', error: expect.stringContaining('draft is kept') })
    fail = false
    expect(await flaky.call('superagent_issue_file', { id: d.id })).toMatchObject({ ok: true, filed: { number: 7 } })
  })
})

describe('the inventory', () => {
  const UNJOINED = 'session-u0000000'
  const team: InventoryTeam = {
    ref: 't-1',
    settings: {
      canvas: 'docs', router: R, members: [M, O], observers: [O],
      approvers: [M],
      sources: { a2a: true }, progressOff: true, decisionPush: true, reviewer: 'dsh/12345678',
      rules: [{ name: 'take-docs', text: '接文档请求', enabled: true }], dispatch: '按仓库派单',
      profiles: { [M]: { role: '写文档', rules: [{ name: 'own-repo', text: '只接 acme/docs' }] } },
      repos: { [M]: 'acme/docs' }, acceptMode: 'auto',
      // W3 fields and an unknown sensitive field the host's settings carry; the inventory must never show them.
      ...({ bots: { a2a: ['market/0123456789abcdef'] }, allowed: { workbench: ['owner'], a2a: ['x/0123456789abcdef'], github: ['someone'] }, mcp: [{ name: 'market', url: 'http://127.0.0.1:9890/mcp' }], prepare: { command: '/home/alice/prep.sh', timeoutMs: 1 }, extraTools: { member: ['bash'] }, blockedTools: ['web_fetch'], github: { repos: ['acme/docs'] }, secretToken: 's3cr3t-w3-value' } as object),
    } as never,
    revisions: { team: 3, dispatch: 1, [`member:${M}`]: 2 },
    seatOf: session => session === M ? 'seat-0000abcd' : undefined,
    children: [{ ref: 'ext/canvas/sales@0a1b2c3d', slots: 2 }],
  }
  const out = orgInventory({
    teams: [team],
    canvases: [
      { name: 'docs', members: [{ ref: R, kind: 'local' }] },
      { name: 'shared-bridge', label: '跨机桥', members: [{ ref: FREE, kind: 'local' }, { ref: 'dsh/446ce672', kind: 'remote' }, { ref: 'superagent-team/d6bf8b860fee4867', kind: 'cli' }] },
    ],
    sessions: [R, M, O, FREE],
    unjoinedSessions: [UNJOINED],
    nameOf: id => `name-${id.slice(8, 9)}`,
    presetOf: id => id === FREE ? 'superagent-member' : id === UNJOINED ? 'superagent-observer' : undefined,
    seatNameOf: id => id === M ? '文档席' : undefined,
    titlePinnedOf: id => id === FREE || id === R,
    staffing: [{ id: 'bp-1', state: 'done', source: 'owner-local', at: '2026-11-13T00:00:00Z', summary: '建队', ops: [{ op: 'team.create' }] }],
  })

  it('has what a builder needs: members by seat, approvers, A2A settings, plain canvases, joined/unjoined candidates, session flags, the ledger (#968 I1)', () => {
    const teams = out.teams as Array<Record<string, unknown>>
    expect(teams[0]).toMatchObject({
      team: 't-1', canvas: 'docs',
      router: { session: R, name: 'name-r', preset: null, seatNameSet: false, titlePinned: true },
      approvers: [{ session: M, name: 'name-m' }],
      a2aSettings: { sources: { a2a: true }, progressOff: true, decisionPush: true, reviewer: 'dsh/12345678' },
      acceptMode: 'auto',
      root: { children: [{ ref: 'ext/canvas/sales@0a1b2c3d', slots: 2 }] },
      rules: { team: [{ name: 'take-docs' }], teamRevision: 3, dispatch: '按仓库派单', dispatchRevision: 1 },
    })
    expect(teams[0]!.members).toEqual([
      { seatId: 'seat-0000abcd', session: M, name: 'name-m', preset: null, kind: 'member', seatNameSet: true, titlePinned: false, role: '写文档', rules: [{ name: 'own-repo', text: '只接 acme/docs', enabled: true }], revision: 2, repo: 'acme/docs' },
      { session: O, name: 'name-o', preset: null, kind: 'observer', seatNameSet: false, titlePinned: false, rules: [], revision: 0 },
    ])
    // Plain canvases exclude team canvases ('docs') and classify local/remote/cli members.
    expect(out.canvases).toEqual([
      {
        canvas: 'shared-bridge', label: '跨机桥',
        members: [
          { member: FREE, kind: 'local', name: 'name-f' },
          { member: 'dsh/446ce672', kind: 'remote' },
          { member: 'superagent-team/d6bf8b860fee4867', kind: 'cli' },
        ],
      },
    ])
    expect(out.candidates).toEqual([
      { session: FREE, name: 'name-f', preset: 'superagent-member', joined: true, seatNameSet: false, titlePinned: true },
      { session: UNJOINED, name: 'name-u', preset: 'superagent-observer', joined: false, seatNameSet: false, titlePinned: false },
    ])
    expect(out.staffing).toEqual([{ id: 'bp-1', state: 'done', source: 'owner-local', at: '2026-11-13T00:00:00Z', summary: '建队', ops: ['team.create'] }])
  })

  it('never shows a W3 field or an unknown sensitive field on settings: bots, allow-lists, MCP, tool grants or blocks, GitHub, commands, paths, secretToken', () => {
    // The note names the kinds it leaves out; the data itself must carry none of them.
    const { note: _note, ...data } = out
    const text = JSON.stringify(data)
    for (const leak of ['bots', 'allowed', 'mcp', '9890', 'prepare', '/home/alice', 'extraTools', 'blockedTools', 'github', 'someone', 'market/0123456789abcdef', 'secretToken', 's3cr3t-w3-value']) expect(text, leak).not.toContain(leak)
  })
})

describe('the inventory edge cases (#1040 review R1, R4, R9, R12)', () => {
  const base: InventoryTeam = {
    ref: 't-1',
    settings: { canvas: 'docs', router: R, members: [M], observers: [], approvers: [M], reviewer: '', rules: [], dispatch: '', profiles: {}, repos: {}, acceptMode: 'auto' },
    revisions: {}, seatOf: () => undefined, children: [],
  }
  const out = orgInventory({
    teams: [base], sessions: [R, M, FREE], unjoinedSessions: [FREE, 'session-u0000000'],
    nameOf: id => id === M ? 'dirty\nname\u0007' : id, presetOf: () => undefined,
    seatNameOf: id => id === M ? '' : undefined, titlePinnedOf: () => false, staffing: [],
  })
  it('lists a joined session once, as joined, even when it is also named unjoined', () => {
    expect((out.candidates as Array<{ session: string; joined: boolean }>).filter(c => c.session === FREE)).toEqual([expect.objectContaining({ session: FREE, joined: true })])
  })
  it('an empty reviewer reads as none, and an empty seat name is not a set seat name', () => {
    expect((out.teams as Array<{ a2aSettings: { reviewer: unknown } }>)[0]!.a2aSettings.reviewer).toBeNull()
    expect((out.teams as Array<{ members: Array<{ seatNameSet: boolean }> }>)[0]!.members[0]!.seatNameSet).toBe(false)
  })
  it('an approver\'s name is cleaned like every other shown name', () => {
    expect((out.teams as Array<{ approvers: Array<{ name: string }> }>)[0]!.approvers).toEqual([{ session: M, name: 'dirty name' }])
  })
})

describe('#968 I2: blueprintDiff shows current and proposed values including real member rules', () => {
  const teamState: DiffTeamState = {
    canvas: 'ops',
    rules: [{ name: 'take-ops', text: '接运维单' }],
    dispatch: '按空闲派单',
    approvers: [M],
    settings: { sources: { a2a: false }, progressOff: false, decisionPush: false, reviewer: 'dsh/11111111' },
    memberRules: { 'seat-0000abcd': [{ name: 'own-repo', text: '只接 acme/docs' }] },
  }
  const diffCtx: DiffContext = {
    canvases: { 'plain-a': [FREE, 'dsh/446ce672'] },
    sessions: {
      [FREE]: { joined: false, title: '旧标题', titlePinned: false, seatName: '旧席名' },
      [JOINED]: { joined: true, titlePinned: false },
    },
    nameOf: id => id === M ? '文档席' : id === O ? '观察席' : id,
  }

  it('renders current and proposed values for team settings, approvers, canvases, sessions, and member:<seatId> rules', () => {
    const lines = blueprintDiff([
      { op: 'team.settings.set', params: { team: 't-ops', sources: { a2a: true }, decisionPush: true, reviewer: 'dsh/87654321' } },
      { op: 'team.approvers.set', params: { team: 't-ops', approvers: [O] } },
      { op: 'canvas.create', params: { canvas: 'new-bridge' } },
      { op: 'canvas.member.add', params: { canvas: 'plain-a', member: 'superagent-team/d6bf8b860fee4867' } },
      { op: 'canvas.member.remove', params: { canvas: 'plain-a', member: 'dsh/446ce672' } },
      { op: 'session.join', params: { session: FREE } },
      { op: 'session.title.set', params: { session: FREE, title: '新标题' } },
      { op: 'session.seatName.set', params: { session: FREE, name: '新席名' } },
      { op: 'team.rules.set', params: { team: 't-ops', scope: 'member:seat-0000abcd', value: [{ name: 'own-repo', text: '接全部仓库' }] } },
      { op: 'session.join', params: { session: JOINED } },
      { op: 'canvas.member.remove', params: { canvas: 'nowhere', member: FREE } },
    ], team => team === 't-ops' ? teamState : undefined, diffCtx)

    expect(lines[0]).toContain('现在：sources = {"a2a":false}；decisionPush = false；reviewer = "dsh/11111111"')
    expect(lines[0]).toContain('改为：sources = {"a2a":true}；decisionPush = true；reviewer = "dsh/87654321"')
    expect(lines[1]).toContain(`现在：${M}（文档席）`)
    expect(lines[1]).toContain(`改为：${O}（观察席）`)
    expect(lines[2]).toContain('现在：（不存在）')
    expect(lines[2]).toContain('改为：普通画布 new-bridge')
    expect(lines[3]).toContain(`现在：${FREE}、dsh/446ce672`)
    expect(lines[3]).toContain(`改为：${FREE}、dsh/446ce672、superagent-team/d6bf8b860fee4867`)
    expect(lines[4]).toContain(`现在：${FREE}、dsh/446ce672`)
    // Exact: the removed member is gone from the proposed list, not merely listed after the right prefix.
    expect(lines[4]!.split('\n')[2]).toBe(`   改为：${FREE}`)
    expect(lines[5]).toContain('现在：未入网')
    expect(lines[5]).toContain('改为：已入网')
    expect(lines[6]).toContain('现在：「旧标题」（自动生成）')
    expect(lines[6]).toContain('改为：「新标题」（已固定）')
    expect(lines[7]).toContain('现在：「旧席名」')
    expect(lines[7]).toContain('改为：「新席名」')
    expect(lines[8]).toContain('现在：「own-repo」只接 acme/docs')
    expect(lines[8]).not.toContain('（该席位当前规则）')
    expect(lines[8]).toContain('改为：「own-repo」接全部仓库')
    // An already joined session is said to be joined now; an unregistered canvas has nothing to remove from.
    expect(lines[9]).toContain('现在：已入网')
    expect(lines[9]).toContain('改为：已入网')
    expect(lines[10]).toContain('现在：（未登记画布）')
    expect(lines[10]).toContain('改为：（无）')
  })
})

describe('the rule templates', () => {
  it('cover the three rule sets, each says where it comes from, and none asks a session to parse a header', () => {
    expect(new Set(RULE_TEMPLATES.map(t => t.scope))).toEqual(new Set(['team', 'dispatch', 'member']))
    for (const t of RULE_TEMPLATES) {
      expect(t.source, t.id).not.toBe('')
      expect(t.scope === 'dispatch' ? typeof t.text : t.rules?.length, t.id).toBeTruthy()
      expect(JSON.stringify(t), t.id).not.toContain('[A2A dispatch]')
    }
  })
})

describe('the preset', () => {
  it('is shipped with no shell, no writes and no ygl-trees', () => {
    const yml = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
    const start = yml.indexOf(`id: ${BUILDER_PRESET}\n`)
    expect(start).toBeGreaterThan(0)
    const nextPreset = yml.indexOf('\n- insert:', start)
    const block = yml.slice(start, nextPreset < 0 ? undefined : nextPreset)
    expect(block).toContain('write: false')
    expect(block).toContain('edit: false')
    for (const absent of ['dsh-tool-bash', 'dsh-tool-pwsh', 'mcp-ygl', 'dsh-tool-web', 'dsh-tool-jobs']) expect(block, absent).not.toContain(absent)
  })
})
