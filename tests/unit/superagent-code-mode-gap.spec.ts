/** #1529: a host whose tools offer no code-mode API shows it in the team's health, the reminder and the banner. */
import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { HealthReminders, problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { en, zh, type A2aNetKey } from '../../src/client/locales.ts'
import { ASSISTANT_PRESET, MEMBER_PRESET, MEMBER_WORK_PRESET, OBSERVER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'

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
  const C = 'session-code0000000001'
  const presets: Record<string, string> = { [R]: ROUTER_PRESET, [M]: MEMBER_PRESET, [W]: MEMBER_WORK_PRESET, [O]: OBSERVER_PRESET, [C]: MEMBER_PRESET, [A]: ASSISTANT_PRESET, [Q]: MEMBER_PRESET, [E]: MEMBER_PRESET, [P]: OBSERVER_PRESET }
  const seen: Record<string, readonly string[] | undefined> = {
    [R]: ['bash'], [M]: ['bash', 'read'], [W]: ['bash'], [O]: ['bash'], [C]: ['run_code', 'bash'], [A]: ['bash'], [Q]: undefined, [E]: [], [P]: ['pwsh', 'read'],
  }
  const team = (gap?: string) => {
    const host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'code-mode-seat-')),
      canvasTeam: (name: string) => name === 'ops' ? { local: Object.keys(presets), remote: [] } : undefined,
      deliverToSession: () => true,
      sessionLoaded: () => true,
      bootSettled: () => true,
      presetOf: (id: string) => presets[id],
      lastRequestTools: (id: string) => seen[id],
      codeModeGap: () => gap,
      logger: { info() {}, warn() {} },
    } as never)
    expect(host.saveSettings({ canvas: 'ops', router: R }, () => true)).toMatchObject({ ok: true })
    return host
  }

  it('reports each seat whose preset carries code mode and whose latest request had a shell tool and no run_code', () => {
    const rows = team().health().filter(p => p.code === 'member-code-mode-off')
    expect(rows).toEqual([
      expect.objectContaining({ session: M, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: W, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: O, reason: 'native-tools', detail: 'bash, no run_code' }),
      expect.objectContaining({ session: P, reason: 'native-tools', detail: 'pwsh, no run_code' }),
    ])
    expect(problemKey(rows[0]!)).toBe(`member-code-mode-off:${M}`)
    expect(problemText(rows[0]!)).toContain('最近一次请求用的是原生工具（bash, no run_code）')
    const row = { ...rows[0]!, name: '成员甲', team: 'ops' }
    expect(healthLine(row, translator(zh) as never)).toBe('ops：成员会话 成员甲 最近一次请求用的是原生工具（bash, no run_code），code mode 没开，而它的预设本该带 code mode。常见原因是本机装的 a2a-net 不认这一版宿主的工具接口：换装支持它的版本，重启宿主')
    expect(healthLine(row, translator(en) as never)).toBe("ops：Member session 成员甲 used native tools on its latest request (bash, no run_code), so code mode is off, though its preset carries code mode. Usually the a2a-net installed here does not know this host's tools API: install a version that does and restart the host.")
  })

  it('reports only the host-wide gap when the tools have no code-mode API at all', () => {
    const rows = team('no-scoped-api').health().filter(p => p.code === 'member-code-mode-off')
    expect(rows).toEqual([expect.objectContaining({ reason: 'no-scoped-api' })])
    expect(rows[0]!.session).toBeUndefined()
  })
})
