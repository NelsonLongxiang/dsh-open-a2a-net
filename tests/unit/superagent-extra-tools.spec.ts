import { rmSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from '../temp-dirs.ts'
import { cliEnv } from '../mesh/harness.ts'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { problemText } from '../../src/superagent/host/health-reminders.ts'
import { closestTools, parseMcpToolName, resolveExtraTools, unresolvedExtraToolHealth } from '../../src/superagent/host/extra-tools.ts'
import { MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'

const execFileAsync = promisify(execFile)
const CLI = resolve(import.meta.dirname, '../../cli/a2a.mjs')
const dirs: string[] = []
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), 'a2a-sa-extratools-')); dirs.push(d); return d }

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeHost(opts: { registered?: () => readonly string[] | undefined; sessionTools?: (id: string) => readonly string[] | undefined; loaded?: ReadonlySet<string>; local?: string[] } = {}) {
  const loaded = opts.loaded ?? new Set(['session-r', 'session-m1'])
  const h = new SuperagentHost({
    home: dir(),
    deliver: () => true,
    sessionLoaded: id => loaded.has(id),
    sessionName: id => id === 'session-r' ? '总工' : id === 'session-m1' ? '开发席' : id,
    canvasTeam: name => name === 'ops' ? { local: opts.local ?? ['session-r', 'session-m1', 'session-m2'], remote: [] } : undefined,
    registeredTools: opts.registered,
    sessionTools: opts.sessionTools,
    now: () => '2026-11-30T10:00:00.000Z',
    logger: { info() {}, warn() {}, error() {} },
  })
  const preset = (id: string) => id === 'session-r' ? ROUTER_PRESET : MEMBER_PRESET
  const bound = h.saveSettings({ canvas: 'ops', router: 'session-r' }, () => true, preset)
  expect(bound.ok).toBe(true)
  return { h, preset }
}

describe('#920 extraTools parsing and closest candidate matching', () => {
  it('parses mcp__ and team__ public tool names and ignores malformed or plain names', () => {
    expect(parseMcpToolName('mcp__workbench-market__dataset_list')).toEqual({ kind: 'mcp', server: 'workbench-market', tool: 'dataset_list' })
    expect(parseMcpToolName('mcp__json-workbench-market__dataset_query')).toEqual({ kind: 'mcp', server: 'json-workbench-market', tool: 'dataset_query' })
    expect(parseMcpToolName('team__market__list_items')).toEqual({ kind: 'team', server: 'market', tool: 'list_items' })
    expect(parseMcpToolName('mcp__')).toBeUndefined()
    expect(parseMcpToolName('mcp__onlyserver')).toBeUndefined()
    expect(parseMcpToolName('mcp__server__')).toBeUndefined()
    expect(parseMcpToolName('bash')).toBeUndefined()
  })

  it('suggests the closest registered publicName when the MCP server prefix differs (comment 7164527357)', () => {
    const registered = [
      'bash',
      'read',
      'mcp__ygl__trees',
      'mcp__json-workbench-market__dataset_list',
      'mcp__json-workbench-market__dataset_query',
      'mcp__json-workbench-market__dataset_upsert',
    ]
    expect(closestTools('mcp__workbench-market__dataset_list', registered)[0]).toBe('mcp__json-workbench-market__dataset_list')
    expect(closestTools('mcp__workbench-market__dataset_query', registered)[0]).toBe('mcp__json-workbench-market__dataset_query')
    expect(closestTools('mcp__json-workbench-market__dataset_lst', registered)[0]).toBe('mcp__json-workbench-market__dataset_list')
    expect(closestTools('mcp__workbench-market__dataset_list', ['bash', 'read', 'mcp__ygl__trees'])).toEqual([])
  })

  it('keeps known-registry classifications separate from unknown-registry member policy diagnostics', () => {
    const extraTools = { member: ['a2a_route', 'mcp__ygl__missing_tool', 'ordinary_tool'] }
    const reasons = (registered: string[] | undefined) => resolveExtraTools(extraTools, registered).unresolved.map(({ name, reason }) => ({ name, reason }))
    expect(reasons(undefined)).toEqual([
      { name: 'a2a_route', reason: 'not-grantable' },
      { name: 'mcp__ygl__missing_tool', reason: 'not-grantable' },
      { name: 'ordinary_tool', reason: 'tool-registry-unavailable' },
    ])
    expect(reasons(['mcp__ygl__trees'])).toEqual([
      { name: 'a2a_route', reason: 'tool-not-registered' },
      { name: 'mcp__ygl__missing_tool', reason: 'tool-not-registered' },
      { name: 'ordinary_tool', reason: 'tool-not-registered' },
    ])
  })

  it('classifies missing host MCP server, missing team MCP server, and missing tool on a present server', () => {
    const res = resolveExtraTools(
      {
        member: [
          'mcp__workbench-market__dataset_list',
          'team__ghost__ping',
          'mcp__ygl__missing_tool',
          'mcp__ygl__trees',
        ],
      },
      ['mcp__ygl__trees', 'mcp__json-workbench-market__dataset_list'],
      [],
    )
    expect(res.effective.member).toEqual(['mcp__ygl__trees'])
    expect(res.unresolved).toEqual([
      expect.objectContaining({
        role: 'member',
        name: 'mcp__workbench-market__dataset_list',
        reason: 'mcp-server-unregistered',
        server: 'workbench-market',
        suggestions: ['mcp__json-workbench-market__dataset_list'],
      }),
      expect.objectContaining({
        role: 'member',
        name: 'team__ghost__ping',
        reason: 'team-mcp-server-missing',
        server: 'ghost',
      }),
      expect.objectContaining({
        role: 'member',
        name: 'mcp__ygl__missing_tool',
        reason: 'tool-not-registered',
        server: 'ygl',
      }),
    ])
  })
})

describe('#920 settings write, state memberTools, and health warnings', () => {
  it('reports a known member scope gap consistently in save, state and health, and clears it after binding', async () => {
    const name = 'mcp__ok__run'
    let scope: string[] = []
    const { h, preset } = makeHost({ registered: () => [name], sessionTools: () => scope, loaded: new Set(['session-r', 'session-m1', 'session-m2']) })
    try {
      const saved = h.saveSettings({ extraTools: { member: [name] } }, () => true, preset)
      expect(saved).toMatchObject({ ok: true, unresolved: expect.arrayContaining([expect.objectContaining({ name, reason: 'not-in-session-scope' })]) })
      const row = h.memberTools().find(r => r.session === 'session-m1')!
      expect(row).toMatchObject({ effective: [], unresolved: [expect.objectContaining({ name, reason: 'not-in-session-scope' })] })
      const problem = h.health().find(p => p.code === 'extra-tool-unresolved')
      expect(problem).toMatchObject({ title: name, reason: 'not-in-session-scope' })
      expect(problemText(problem!)).toContain('会话')
      scope = [name]
      expect(h.saveSettings({ extraTools: { member: [name] } }, () => true, preset)).toMatchObject({ ok: true, unresolved: [] })
      expect(h.memberTools().find(r => r.session === 'session-m1')?.effective).toEqual([name])
      expect(h.health().filter(p => p.code === 'extra-tool-unresolved')).toEqual([])
    } finally { await h.stop() }
  })

  it('#1499: a scope that cannot be read raises nothing, loaded or not; a scope that can be read and lacks the tool does', async () => {
    const name = 'mcp__ok__run'
    let scope: readonly string[] | undefined
    const loaded = new Set(['session-r', 'session-m2'])
    const { h, preset } = makeHost({ registered: () => [name], sessionTools: id => id === 'session-m1' ? scope : [name], loaded })
    try {
      // The receipt of the write keeps the row: only health leaves it out.
      expect(h.saveSettings({ extraTools: { member: [name] } }, () => true, preset)).toMatchObject({
        ok: true, unresolved: [expect.objectContaining({ name, reason: 'session-scope-unknown', session: 'session-m1' })],
      })
      const row = () => h.memberTools().find(r => r.session === 'session-m1')!
      const problems = () => h.health().filter(p => p.code === 'extra-tool-unresolved')
      // Not loaded: the row says the scope is unknown; health says nothing.
      expect(row()).toMatchObject({ sessionLoaded: false, unresolved: [expect.objectContaining({ name, reason: 'session-scope-unknown' })] })
      expect(problems()).toEqual([])
      // Counted as loaded with the scope still unreadable, like a member the host unloaded for being idle (#1488): the same.
      loaded.add('session-m1')
      expect(row()).toMatchObject({ sessionLoaded: true, unresolved: [expect.objectContaining({ name, reason: 'session-scope-unknown' })] })
      expect(problems()).toEqual([])
      // Readable and without the tool: raised. With the tool: cleared.
      scope = []
      expect(problems()).toEqual([expect.objectContaining({ title: name, reason: 'not-in-session-scope' })])
      scope = [name]
      expect(problems()).toEqual([])
    } finally { await h.stop() }
  })

  it('never calls unknown session scope effective or overrides canonical role refusal for unloaded members', async () => {
    const { h, preset } = makeHost({ registered: () => ['a2a_route', 'mcp__ok__run'], loaded: new Set(['session-r']) })
    try {
      h.saveSettings({ extraTools: { member: ['a2a_route', 'mcp__ok__run'] } }, () => true, preset)
      expect(h.memberTools().find(r => r.session === 'session-m1')).toMatchObject({
        sessionLoaded: false, effective: [], unresolved: [
          expect.objectContaining({ name: 'a2a_route', reason: 'not-grantable' }),
          expect.objectContaining({ name: 'mcp__ok__run', reason: 'session-scope-unknown' }),
        ],
      })
    } finally { await h.stop() }
  })

  it('treats an absent host MCP registration as unknown configuration, including when another tool from the server is registered', () => {
    for (const registered of [[], ['mcp__ready__other']]) {
      const item = resolveExtraTools({ member: ['mcp__ready__run'] }, registered).unresolved[0]!
      expect(item.reason).toBe(registered.length === 0 ? 'mcp-server-unregistered' : 'tool-not-registered')
      expect(item.nextStep).toContain('configuration')
      expect(item.nextStep).not.toContain('is not configured')
      expect(item.nextStep).not.toContain('is configured, but')
      expect(item.nextStep).not.toContain('Add it')
    }
  })

  it('saves extraTools normally while returning unresolved entries with closest candidates and emitting grouped health warnings', async () => {
    let registered = ['bash', 'mcp__json-workbench-market__dataset_list', 'mcp__json-workbench-market__dataset_query']
    const { h, preset } = makeHost({
      registered: () => registered,
      sessionTools: () => registered,
      loaded: new Set(['session-r', 'session-m1', 'session-m2']),
    })

    const saved = h.saveSettings({
      extraTools: {
        member: [
          'mcp__workbench-market__dataset_query',
          'mcp__workbench-market__dataset_upsert',
          'mcp__workbench-market__dataset_list',
        ],
      },
    }, () => true, preset)

    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    // Writing still persists extraTools as requested.
    expect(saved.settings.extraTools?.member).toEqual([
      'mcp__workbench-market__dataset_query',
      'mcp__workbench-market__dataset_upsert',
      'mcp__workbench-market__dataset_list',
    ])
    expect(saved.unresolved).toHaveLength(3)
    expect(saved.unresolved?.[0]).toMatchObject({
      role: 'member',
      name: 'mcp__workbench-market__dataset_query',
      reason: 'mcp-server-unregistered',
      server: 'workbench-market',
      suggestions: ['mcp__json-workbench-market__dataset_query'],
    })
    expect(saved.unresolved?.[2]).toMatchObject({
      name: 'mcp__workbench-market__dataset_list',
      suggestions: ['mcp__json-workbench-market__dataset_list'],
    })

    // Health groups the 3 missing tools under one missing-server problem and tells where to configure.
    const health = h.health()
    const unresolvedProblem = health.find(p => p.code === 'extra-tool-unresolved')
    expect(unresolvedProblem).toMatchObject({
      code: 'extra-tool-unresolved',
      title: 'workbench-market',
      reason: 'mcp-server-unregistered',
    })
    expect(unresolvedProblem?.detail).toContain('mcp__workbench-market__dataset_list')
    expect(unresolvedProblem?.detail).toContain('mcp__json-workbench-market__dataset_list')
    const text = problemText(unresolvedProblem!)
    expect(text).toContain('workbench-market')
    expect(text).toContain('cordis.yml')

    // Fixing extraTools to the registered public names clears both unresolved and health.
    const fixed = h.saveSettings({
      extraTools: { member: ['mcp__json-workbench-market__dataset_list', 'mcp__json-workbench-market__dataset_query'] },
    }, () => true, preset)
    expect(fixed.ok).toBe(true)
    if (fixed.ok) expect(fixed.unresolved).toEqual([])
    expect(h.health().filter(p => p.code === 'extra-tool-unresolved')).toEqual([])

    // Dropping the registered tools later surfaces in health again.
    registered = ['bash']
    expect(h.health().find(p => p.code === 'extra-tool-unresolved')).toMatchObject({
      title: 'json-workbench-market',
      reason: 'mcp-server-unregistered',
    })
    await h.stop()
  })

  it('reports per-member effective and unresolved tools in state(), distinguishing session scope, blockedTools, and unloaded members', async () => {
    const registered = ['bash', 'mcp__ok__run', 'mcp__preset_only__tool', 'a2a_route']
    const { h, preset } = makeHost({
      registered: () => registered,
      sessionTools: id => id === 'session-m1' ? ['bash', 'mcp__ok__run'] : id === 'session-r' ? ['mcp__ok__run'] : undefined,
      loaded: new Set(['session-r', 'session-m1']),
    })

    h.saveSettings({
      extraTools: {
        router: ['mcp__ok__run', 'a2a_route'],
        member: ['mcp__ok__run', 'mcp__preset_only__tool', 'mcp__missing__call', 'bash'],
      },
      blockedTools: ['bash'],
    }, () => true, preset)

    const st = h.state() as { memberTools: Array<{ session: string; name?: string; role: string; sessionLoaded: boolean; effective: string[]; unresolved: Array<{ name: string; reason: string }> }> }
    const routerRow = st.memberTools.find(r => r.session === 'session-r')
    expect(routerRow).toMatchObject({
      role: 'router',
      sessionLoaded: true,
      effective: ['mcp__ok__run'],
      unresolved: [expect.objectContaining({ name: 'a2a_route', reason: 'not-grantable' })],
    })

    const m1Row = st.memberTools.find(r => r.session === 'session-m1')
    expect(m1Row).toMatchObject({
      name: '开发席',
      role: 'member',
      sessionLoaded: true,
      effective: ['mcp__ok__run'],
      unresolved: [
        expect.objectContaining({ name: 'mcp__preset_only__tool', reason: 'not-in-session-scope' }),
        expect.objectContaining({ name: 'mcp__missing__call', reason: 'mcp-server-unregistered', server: 'missing' }),
        expect.objectContaining({ name: 'bash', reason: 'blocked-by-policy' }),
      ],
    })

    // An unloaded member has unknown scope; host registrations do not prove tools are effective.
    const m2Row = st.memberTools.find(r => r.session === 'session-m2')
    expect(m2Row).toMatchObject({
      role: 'member',
      sessionLoaded: false,
      effective: [],
      unresolved: [
        expect.objectContaining({ name: 'mcp__ok__run', reason: 'session-scope-unknown' }),
        expect.objectContaining({ name: 'mcp__preset_only__tool', reason: 'session-scope-unknown' }),
        expect.objectContaining({ name: 'mcp__missing__call', reason: 'mcp-server-unregistered' }),
        expect.objectContaining({ name: 'bash', reason: 'blocked-by-policy' }),
      ],
    })
    await h.stop()
  })

  it.each([false, true])('reports unavailable registry at write, state and health without inferring missing configuration (reader wired=%s)', async wired => {
    const name = 'mcp__ghost__op'
    let registered: string[] | undefined
    let visible: string[] = []
    const { h, preset } = makeHost({ registered: wired ? () => registered : undefined, sessionTools: () => visible })
    try {
      const saved = h.saveSettings({ extraTools: { member: [name, 'a2a_route', 'blocked_tool'] }, blockedTools: ['blocked_tool'] }, () => true, preset)
      expect(saved).toMatchObject({ ok: true, settings: { extraTools: { member: [name, 'a2a_route', 'blocked_tool'] } } })
      if (!saved.ok) throw new Error(saved.error)
      const diagnostic = { name, reason: 'tool-registry-unavailable', server: 'ghost' }
      expect(saved.unresolved).toEqual(expect.arrayContaining([expect.objectContaining(diagnostic)]))
      const row = h.memberTools().find(r => r.session === 'session-m1')!
      expect(row).toMatchObject({ effective: [], unresolved: [
        expect.objectContaining(diagnostic),
        expect.objectContaining({ name: 'a2a_route', reason: 'not-grantable' }),
        expect.objectContaining({ name: 'blocked_tool', reason: 'blocked-by-policy' }),
      ] })
      const problem = h.health().find(p => p.code === 'extra-tool-unresolved' && p.title === name)!
      expect(problem).toMatchObject({ reason: diagnostic.reason })
      expect(problemText(problem)).toContain('注册表不可用')
      expect(row.unresolved[0]!.nextStep).not.toContain('is not configured')
      expect(row.unresolved[0]!.suggestions).toBeUndefined()
      visible = [name]
      expect(h.memberTools().find(r => r.session === 'session-m1')!.effective).toEqual([name])
      expect(h.health().filter(p => p.code === 'extra-tool-unresolved' && p.title === name)).toEqual([])
      visible = []
      if (wired) {
        registered = []
        expect(h.memberTools().find(r => r.session === 'session-m1')!.unresolved[0]).toMatchObject({ reason: 'mcp-server-unregistered' })
        registered = [name]
        visible = [name]
        expect(h.saveSettings({ extraTools: { member: [name] } }, () => true, preset)).toMatchObject({ ok: true, unresolved: [] })
        expect(h.memberTools().find(r => r.session === 'session-m1')!.effective).toEqual([name])
        expect(h.health().filter(p => p.code === 'extra-tool-unresolved')).toEqual([])
      }
    } finally { await h.stop() }
  })

  it('keeps an unresolved member diagnostic when another member has a confirmed binding', async () => {
    const name = 'mcp__mixed__op'
    const { h, preset } = makeHost({ sessionTools: id => id === 'session-m1' ? [name] : undefined })
    try {
      const saved = h.saveSettings({ extraTools: { member: [name] } }, () => true, preset)
      expect(saved).toMatchObject({ ok: true, unresolved: [expect.objectContaining({ name, reason: 'tool-registry-unavailable' })] })
      expect(h.memberTools().find(row => row.session === 'session-m1')).toMatchObject({ effective: [name], unresolved: [] })
      expect(h.memberTools().find(row => row.session === 'session-m2')).toMatchObject({ effective: [], unresolved: [expect.objectContaining({ name, reason: 'tool-registry-unavailable' })] })
      expect(h.health()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'extra-tool-unresolved', title: name, reason: 'tool-registry-unavailable' })]))
    } finally { await h.stop() }
  })

  it('retains the role fallback when the team has no member sessions', async () => {
    const name = 'mcp__future__op'
    const { h, preset } = makeHost({ local: ['session-r'] })
    try {
      const saved = h.saveSettings({ extraTools: { member: [name, 'a2a_route'] } }, () => true, preset)
      expect(saved).toMatchObject({ ok: true, unresolved: [
        expect.objectContaining({ name, reason: 'tool-registry-unavailable' }),
        expect.objectContaining({ name: 'a2a_route', reason: 'not-grantable' }),
      ] })
      expect(h.memberTools().every(row => row.role === 'router')).toBe(true)
      expect(h.health()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'extra-tool-unresolved', title: name, reason: 'tool-registry-unavailable' })]))
    } finally { await h.stop() }
  })

  it('unresolvedExtraToolHealth separates missing host MCP servers, missing team MCP servers, and missing tools', () => {
    const problems = unresolvedExtraToolHealth([
      { role: 'member', name: 'mcp__s1__a', reason: 'mcp-server-unregistered', server: 's1', nextStep: 'x' },
      { role: 'member', name: 'mcp__s1__b', reason: 'mcp-server-unregistered', server: 's1', nextStep: 'x' },
      { role: 'member', name: 'team__t1__a', reason: 'team-mcp-server-missing', server: 't1', nextStep: 'x' },
      { role: 'member', name: 'custom_missing', reason: 'tool-not-registered', nextStep: 'x' },
    ])
    expect(problems).toHaveLength(3)
    expect(problems.map(p => [p.title, p.reason])).toEqual([
      ['s1', 'mcp-server-unregistered'],
      ['team:t1', 'team-mcp-server-missing'],
      ['custom_missing', 'tool-not-registered'],
    ])
  })
})

describe('#920 CLI a2a-net user state --team output', () => {
  it('prints per-member effective and unresolved tools in plain text and preserves JSON output', async () => {
    const payload = {
      tickets: [{ id: 't1', stage: { stage: 'working' }, title: '供数任务', ended: false }],
      memberTools: [
        {
          session: 'session-m1',
          name: '采集席',
          role: 'member',
          sessionLoaded: true,
          effective: ['mcp__ygl__trees'],
          unresolved: [{
            role: 'member',
            name: 'mcp__workbench-market__dataset_list',
            reason: 'mcp-server-unregistered',
            server: 'workbench-market',
            suggestions: ['mcp__json-workbench-market__dataset_list'],
            nextStep: 'Configure MCP server',
          }],
        },
        {
          session: 'session-r',
          name: '总工',
          role: 'router',
          sessionLoaded: true,
          effective: [],
          unresolved: [],
        },
        { session: 'session-m2', name: '未加载成员', role: 'member', sessionLoaded: false, effective: [], unresolved: [{ role: 'member', name: 'registered_tool', reason: 'session-scope-unknown', nextStep: 'Load the session to verify' }] },
      ],
    }
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const homeDir = dir()
    const base = `http://127.0.0.1:${addr.port}`
    writeFileSync(join(homeDir, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_testtoken1234567890' } } }))
    const env = cliEnv(homeDir)
    try {
      const plain = await execFileAsync(process.execPath, [CLI, 'user', 'state', '--team', 'ops', '--home', `http://127.0.0.1:${addr.port}`], { env })
      expect(plain.stdout).toContain('t1  working  供数任务')
      expect(plain.stdout).toContain('tools  采集席 (member)  effective: mcp__ygl__trees  unresolved: mcp__workbench-market__dataset_list[mcp-server-unregistered (did you mean mcp__json-workbench-market__dataset_list?)]')
      expect(plain.stdout).not.toContain('tools  总工')
      expect(plain.stdout).toContain('tools  未加载成员 (member)  effective: (none)  unresolved: registered_tool[session-scope-unknown]')

      const jsonOut = await execFileAsync(process.execPath, [CLI, 'user', 'state', '--team', 'ops', '--json', '--home', `http://127.0.0.1:${addr.port}`], { env })
      expect(JSON.parse(jsonOut.stdout).memberTools).toHaveLength(3)
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })
})
