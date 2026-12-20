/** #1529: a host whose tools offer no code-mode API shows it in the team's health, the reminder and the banner. */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { packedFiles } from '../packed-files.ts'
import { HealthReminders, problemKey, problemText, type HealthProblem } from '../../src/superagent/host/health-reminders.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { en, zh, type A2aNetKey } from '../../src/client/locales.ts'
import { ASSISTANT_PRESET, MEMBER_PRESET, MEMBER_WORK_PRESET, OBSERVER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { SeatRequests } from '../../src/superagent/ptc.ts'
import { Session, SessionId } from '@deepseek-ai/dsh-session'

function translator(dict: Record<A2aNetKey, string>) {
  return (key: A2aNetKey, params?: Record<string, string>) => {
    let text = dict[key] ?? key
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, v)
    return text
  }
}

describe('member-code-mode-off (#1529)', () => {
  it('reports the gap while the tools have no code-mode API, and takes the card back once they do', () => {
    let gap: string | undefined = 'no-scoped-api'
    const host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'code-mode-gap-')),
      canvasTeam: (name: string) => name === 'ops' ? { local: ['session-router00000001'], remote: [] } : undefined,
      deliverToSession: () => true,
      sessionLoaded: () => true,
      bootSettled: () => true,
      codeModeGap: () => gap,
      logger: { info() {}, warn() {} },
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'session-router00000001' }, () => true)).toMatchObject({ ok: true })

    const problems = host.health()
    const row = problems.find(p => p.code === 'member-code-mode-off')
    // The read-only view (the CLI's and other readers' state) shows it too.
    expect((host.state({}, { readOnlyHealth: true }).health as Array<{ code: string }>).filter(p => p.code === 'member-code-mode-off')).toHaveLength(1)
    expect(row).toMatchObject({ code: 'member-code-mode-off', reason: 'no-scoped-api', detail: 'no setRoot, setExecutor or presentAs' })
    expect(problemKey(row!)).toBe('member-code-mode-off:')
    const text = problemText(row!)
    expect(text).toContain('code mode 没开')
    expect(text).toContain('no setRoot, setExecutor or presentAs')

    const cards: Array<{ id: string; question: string }> = [], takenBack: string[] = []
    const reminders = new HealthReminders(
      question => { const id = `card-${String(cards.length + 1)}`; cards.push({ id, question }); return id },
      id => { takenBack.push(id); const at = cards.findIndex(c => c.id === id); if (at >= 0) cards.splice(at, 1) },
      () => cards,
      () => '2026-12-20T07:00:00Z',
    )
    const now = Date.parse('2026-12-20T07:00:00Z')
    reminders.tick(problems, now)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.question).toContain('code mode 没开')
    reminders.tick(host.health(), now + 60_000)
    expect(cards).toHaveLength(1)

    const zhLine = healthLine({ ...row!, team: 'ops' }, translator(zh) as never)
    const enLine = healthLine({ ...row!, team: 'ops' }, translator(en) as never)
    expect(zhLine).toBe('ops：团队席位用的是原生工具，code mode 没开：宿主的工具服务没有本插件认得的 code mode 接口（no setRoot, setExecutor or presentAs）。换装支持这一版宿主的 a2a-net，或换回本插件支持的宿主（DSH 0.2.2 的 setExecutor、0.3.0 的 setRoot，见 docs/guides/a2a-ptc.md）')
    expect(enLine).toBe("ops：Team members use native tools and code mode is off: the host's tools offer no code-mode API this plugin knows (no setRoot, setExecutor or presentAs). Install an a2a-net that supports this host, or go back to a DSH this plugin supports (0.2.2 with setExecutor, 0.3.0 with setRoot; see docs/guides/a2a-ptc.md)")

    gap = undefined
    const after = host.health()
    expect(after.some(p => p.code === 'member-code-mode-off')).toBe(false)
    reminders.tick(after, now + 120_000)
    expect(takenBack).toEqual(['card-1'])
  })

  it('raises nothing when the host gives no reading', () => {
    const host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'code-mode-gap-')),
      canvasTeam: (name: string) => name === 'ops' ? { local: ['session-router00000001'], remote: [] } : undefined,
      deliverToSession: () => true,
      sessionLoaded: () => true,
      bootSettled: () => true,
      logger: { info() {}, warn() {} },
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: 'session-router00000001' }, () => true)).toMatchObject({ ok: true })
    expect(host.health().some(p => p.code === 'member-code-mode-off')).toBe(false)
  })
})

describe('a seat whose latest request had native tools (#1529)', () => {
  const R = 'session-router00000001', M = 'session-member00000001', W = 'session-mwork000000001', O = 'session-observer000001'
  const A = 'session-assist00000001', Q = 'session-quiet000000001', E = 'session-empty000000001', P = 'session-pwsh0000000001'
  const C = 'session-code0000000001', U = 'session-nopreset000001', D = 'session-readonly000001', X = 'session-routerpre00001'
  // U has no known preset, D saw no shell tool, X is a plain seat that runs the router's preset: all three stay quiet.
  const presets: Record<string, string | undefined> = {
    [R]: ROUTER_PRESET, [M]: MEMBER_PRESET, [W]: MEMBER_WORK_PRESET, [O]: OBSERVER_PRESET, [C]: MEMBER_PRESET, [A]: ASSISTANT_PRESET,
    [Q]: MEMBER_PRESET, [E]: MEMBER_PRESET, [P]: OBSERVER_PRESET, [U]: undefined, [D]: MEMBER_PRESET, [X]: ROUTER_PRESET,
  }
  const seen: Record<string, readonly string[] | undefined> = {
    [R]: ['bash'], [M]: ['bash', 'read'], [W]: ['bash'], [O]: ['bash'], [C]: ['run_code', 'bash'], [A]: ['bash'], [Q]: undefined, [E]: [],
    [P]: ['pwsh', 'read'], [U]: ['bash'], [D]: ['read'], [X]: ['bash'],
  }
  type Seat = { preset: string | undefined; tools: readonly string[] } | undefined
  const hostOf = (local: readonly string[], seatRequest: (id: string) => Seat, gap?: string, rowMode?: boolean) => {
    const host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'code-mode-seat-')),
      canvasTeam: (name: string) => name === 'ops' ? { local, remote: [] } : undefined,
      deliverToSession: () => true,
      sessionLoaded: () => true,
      bootSettled: () => true,
      presetOf: (id: string) => presets[id],
      seatRequest,
      toolsRowMode: () => rowMode === true,
      codeModeGap: () => gap,
      logger: { info() {}, warn() {} },
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: R }, () => true)).toMatchObject({ ok: true })
    return host
  }
  const team = (gap?: string, rowMode?: boolean) => hostOf(Object.keys(presets), id => {
    const tools = seen[id]
    return tools === undefined ? undefined : { preset: presets[id], tools }
  }, gap, rowMode)
  const seatRows = (host: SuperagentHost) => host.health().filter(p => p.code === 'member-code-mode-off')

  it('reports each seat whose preset carries code mode and whose latest request had a shell tool and no run_code', () => {
    const rows = seatRows(team())
    expect(rows).toEqual([
      expect.objectContaining({ session: M, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: W, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: O, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: P, reason: 'native-tools', detail: 'pwsh, no run_code' }),
    ])
    expect(problemKey(rows[0]!)).toBe(`member-code-mode-off:${M}`)
    const row = { ...rows[0]!, name: '成员甲', team: 'ops' }
    const zhText = '成员会话 成员甲 最近一次请求用的是原生工具（bash, no run_code），而它的预设本该带 code mode。原因看宿主日志里以 superagent: 开头的警告（optional PTC activation skipped、waiting for a compatible provider 等），见 docs/design/superagent-ptc-activation.md；它下一次请求带上 run_code 后，这一行自动消失'
    expect(problemText(row)).toBe(zhText)
    expect(healthLine(row, translator(zh) as never)).toBe(`ops：${zhText}`)
    expect(healthLine(row, translator(en) as never)).toBe('ops：Member session 成员甲 used native tools on its latest request (bash, no run_code), though its preset carries code mode. For the cause, see the host log warnings that start with superagent: (optional PTC activation skipped, waiting for a compatible provider, and so on) and docs/design/superagent-ptc-activation.md. The row clears when that session next sends a request with run_code')
  })

  it('gives old tools, which present each scope by the tools row mode, one host row that names the seats and leads with the upgrade (review of #1532, S2; second review, S1 and S2)', () => {
    const rows = seatRows(team(undefined, true))
    expect(rows).toEqual([expect.objectContaining({ reason: 'tools-row-mode', count: 4, detail: `${M} (bash), ${W} (bash), ${O} (bash), ${P} (pwsh)` })])
    expect(rows[0]!.session).toBeUndefined()
    expect(problemKey(rows[0]!)).toBe('member-code-mode-off:tools-row-mode')
    const row = { ...rows[0]!, detail: '成员甲 (bash), 观察者 (bash)', count: 2, team: 'ops' }
    const zhText = '本团队 2 个预设本该带 code mode 的席位，最近一次请求用的是原生工具（成员甲 (bash), 观察者 (bash)）。这一版宿主（DSH 0.2.1）的工具按宿主配置里 tools 行的 mode 给所有会话呈现工具，默认是 native。推荐换到 DSH 0.2.2 或 0.3.0：本插件在那里只给成员、办公模式成员和观察者开 code mode，宿主要有相容的 PTC runtime。tools 行设成 ptc 会让总工、组队顾问在内的所有会话都换成 code mode，没有 PTC runtime 时这些会话建不出请求。见 docs/design/superagent-ptc-activation.md；这些席位下一次请求都带上 run_code 后，这一行自动消失'
    expect(problemText(row)).toBe(zhText)
    expect(healthLine(row, translator(zh) as never)).toBe(`ops：${zhText}`)
    expect(healthLine(row, translator(en) as never)).toBe('ops：2 seat(s) of this team whose presets carry code mode used native tools on their latest request (成员甲 (bash), 观察者 (bash)). The tools of this host (DSH 0.2.1) present tools to every session by the mode field on the tools row of the host config, native by default. Move to DSH 0.2.2 or 0.3.0, where this plugin turns code mode on for members, member-work seats and observers only, given a compatible PTC runtime. Setting the tools row to ptc switches every session to code mode, the router and builder included, and without a PTC runtime those sessions cannot build a request. See docs/design/superagent-ptc-activation.md. The row clears when each of those seats next sends a request with run_code')
  })

  it('keeps the old-tools row to one card when seats come and go, and clips a long seat name (second review of #1532, S2)', () => {
    const host = hostOf(Object.keys(presets), id => id === M || id === W ? { preset: presets[id], tools: ['bash'] } : undefined, undefined, true)
    const [row] = seatRows(host)
    expect(row).toMatchObject({ reason: 'tools-row-mode', count: 2 })
    expect(problemKey(row!)).toBe(problemKey({ code: 'member-code-mode-off', reason: 'tools-row-mode', count: 1, detail: 'x' }))
    const named = hostOf([R, M], id => id === M ? { preset: presets[id], tools: ['bash'] } : undefined, undefined, true)
    ;(named as unknown as { d: { sessionName: (id: string) => string } }).d.sessionName = () => '名'.repeat(100)
    expect(seatRows(named)[0]!.detail).toBe(`${'名'.repeat(40)}… (60 more characters) (bash)`)
  })

  it('keys the old-tools row apart from the no-API row, so a card about one is taken back when the other comes (review of #1538, S1)', () => {
    const oldTools: HealthProblem = { code: 'member-code-mode-off', reason: 'tools-row-mode', count: 2, detail: `${M} (bash), ${W} (bash)` }
    const noApi: HealthProblem = { code: 'member-code-mode-off', reason: 'no-scoped-api', detail: 'no setRoot, setExecutor or presentAs' }
    expect(problemKey(noApi)).toBe('member-code-mode-off:')
    const cards: Array<{ id: string; question: string }> = [], takenBack: string[] = []
    const reminders = new HealthReminders(
      question => { const id = `card-${String(cards.length + takenBack.length + 1)}`; cards.push({ id, question }); return id },
      id => { takenBack.push(id); const at = cards.findIndex(c => c.id === id); if (at >= 0) cards.splice(at, 1) },
      () => cards,
      () => '2026-12-20T07:00:00Z',
    )
    const now = Date.parse('2026-12-20T07:00:00Z')
    reminders.tick([oldTools], now)
    expect(cards.map(c => c.question)).toEqual([expect.stringContaining('这一版宿主（DSH 0.2.1）')])
    // The host moves to tools whose code-mode API this plugin does not know: the upgrade advice goes, and the new advice comes.
    reminders.tick([noApi], now + 60_000)
    expect(takenBack).toEqual(['card-1'])
    expect(cards.map(c => c.question)).toEqual([expect.stringContaining('换装支持这一版宿主的 a2a-net')])
  })

  it('ships every document a shipped text cites: src/, cli/, cordis.patch.yml and the skill (review of #1538, S2; #1558)', () => {
    const root = new URL('../../', import.meta.url)
    const under = (dir: string, name: RegExp): string[] => readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' }).filter(file => name.test(file)).map(file => `${dir}/${file}`)
    // The skill's pages ship as lib/skill (scripts/copy-skill.mjs), every line of them a text.
    const sources = [...under('src', /\.(?:tsx?|mjs)$/), ...under('cli', /\.(?:tsx?|mjs)$/), 'cordis.patch.yml', ...under('src/skill', /\.md$/)]
    // The texts, not the comments: a comment may cite a design note that stays in the repository.
    const comment = (path: string): RegExp | undefined => path.endsWith('.md') ? undefined : path.endsWith('.yml') ? /^\s*#/ : /^\s*(\*|\/\/|\/\*)/
    const cited = new Set(sources
      .flatMap(path => readFileSync(new URL(path, root), 'utf8').split('\n').filter(line => comment(path)?.test(line) !== true)
        // A link names where its document is, which need not be the package.
        .flatMap(line => [...line.replace(/https?:\/\/\S+/g, '').matchAll(/docs\/[\w./-]+\.md/g)].map(m => m[0]))))
    for (const doc of ['docs/design/superagent-ptc-activation.md', 'docs/design/superagent-pi-platform.md', 'docs/protocol/delivery-origin-auth.md', 'docs/sdk.md']) expect(cited).toContain(doc)
    // What npm packs: a document moved, renamed, ignored or excluded ships nothing (review of #1551, N1; of #1559, N1).
    const packed = packedFiles()
    for (const doc of cited) expect(packed.has(doc), doc).toBe(true)
  })

  it('reports only the host-wide gap when the tools have no code-mode API at all', () => {
    const rows = team('no-scoped-api').health().filter(p => p.code === 'member-code-mode-off')
    expect(rows).toEqual([expect.objectContaining({ reason: 'no-scoped-api' })])
    expect(rows[0]!.session).toBeUndefined()
  })

  // Real Sessions, restored the way the host restores a seat from the log an earlier process wrote.
  const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  const header = (...names: string[]) => ({ header: { config: { provider: 'p', model: 'm' }, tools: names.map(schema) }, reason: 'initial' }) as never
  const sessionOf = (stored: readonly unknown[] = []) => Session.create(SessionId(M), stored as never, { version: 4, id: M, createdAt: Date.now(), isSeeded: false } as never)

  it('says nothing for a seat restored from its log until its first request since the load (review of #1532, B1)', () => {
    const before = sessionOf()
    before.append('request/header', header('bash', 'read'))
    const loaded = sessionOf(before.snapshotEvents())
    const requests = new SeatRequests()
    const host = hostOf([R, M], id => id === M ? requests.read(id, { session: loaded }, false, MEMBER_PRESET) : undefined)
    expect(seatRows(host)).toEqual([])
    loaded.append('request/header', header('bash'))
    expect(seatRows(host)).toEqual([expect.objectContaining({ session: M, reason: 'native-tools', detail: 'bash, no run_code' })])
    loaded.append('request/header', header('run_code'))
    expect(seatRows(host)).toEqual([])
  })

  it('keeps the card through an idle release and the next wake, until the first request after the wake (review of #1532, S3)', () => {
    const first = sessionOf()
    first.append('request/header', header('bash'))
    let agent: { session: unknown } | undefined = { session: first }, idle = false
    const requests = new SeatRequests()
    const host = hostOf([R, M], id => id === M ? requests.read(id, agent, idle, agent === undefined ? undefined : MEMBER_PRESET) : undefined)
    const cards: Array<{ id: string; question: string }> = [], takenBack: string[] = []
    const reminders = new HealthReminders(
      question => { const id = `card-${String(cards.length + takenBack.length + 1)}`; cards.push({ id, question }); return id },
      id => { takenBack.push(id); const at = cards.findIndex(c => c.id === id); if (at >= 0) cards.splice(at, 1) },
      () => cards,
      () => '2026-12-20T08:00:00Z',
    )
    const t0 = Date.parse('2026-12-20T08:15:00Z')
    const look = (n: number) => { reminders.tick(host.health(), t0 + n * 15 * 60_000); return cards.map(c => c.id) }
    expect(look(0)).toEqual(['card-1'])
    agent = undefined; idle = true // idle-released: unloaded, and the registry no longer knows its preset
    expect(look(1)).toEqual(['card-1'])
    const woken = sessionOf(first.snapshotEvents())
    agent = { session: woken }; idle = false // woken: restored from its log, no request yet
    expect(look(2)).toEqual(['card-1'])
    woken.append('request/header', header('run_code'))
    expect(look(3)).toEqual([])
    expect(takenBack).toEqual(['card-1'])
  })
})
