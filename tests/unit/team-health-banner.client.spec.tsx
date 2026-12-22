// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { TeamHealthBanner, cleanName as clientCleanName, healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { cleanName as hostCleanName, NAME_MAX } from '../../src/superagent/host/health-reminders.ts'
import { en, zh } from '../../src/client/locales.ts'

const t = ((key: string, values?: Record<string, string>) => Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, value), (en as Record<string, string>)[key] ?? key)) as never
const serve = (health: unknown[]) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ decisions: [], health }) }) as Response))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the two name cleaners (host and banner twin)', () => {
  const NAMES = [
    'plain', '开发席 (aaaaaaaa)', 'open-a2a-net-开发 (9b542ad3)',
    '😀'.repeat(200), '😀'.repeat(120), '😀'.repeat(121),
    'x'.repeat(119), 'x'.repeat(120), 'x'.repeat(121), 'x'.repeat(400),
    'a\u0007'.repeat(200), 'x'.repeat(119) + '\u0007x', 'x'.repeat(120) + '\u0007x', '\u200b' + 'x'.repeat(130),
    'e\u0301'.repeat(100), 'a\u0301\u0302b', '\u0301leading-combining',
    '👨\u200d👩\u200d👧', '👨\u200d👩\u200d👧'.repeat(40), 'می\u200cخواهم',
    'a\u200bb\u200eb\u200fb', 'a\u061cb', '\ufeffabc', '\u2060a\u2061b\u2064c',
    '\u202aa\u202bb\u202cc\u202dd\u202ee', '\u2066a\u2067b\u2068c\u2069',
    'a\u0085b\u009fc\u007fd', 'a\u0000b\u001fc',
    'a\u2028b\u2029c', 'a\r\nb', '\ta\tb\t', '  a   b  ', 'a \t b',
    'a\u{E0041}b\u{E007F}', '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    'http://example.test:8080/x?token=abc',
    '', ' ', '\u0007', '\t \n', '\u200b', '\u202e',
  ]
  it('the banner twin gives exactly what the host gives, for every name (surrogate pairs, combining marks, joiners, isolates, BOM, ALM, C1, line separators, 119/120/121 long)', () => {
    for (const n of NAMES) expect(clientCleanName(n), JSON.stringify(n.slice(0, 40))).toBe(hostCleanName(n))
    // The set is not vacuous: most of it is changed by the cleaner.
    expect(NAMES.filter((n) => hostCleanName(n) !== n).length).toBeGreaterThan(20)
  })
  it('both give the documented results: lengths cut by character, joiners and tag characters kept, invisible marks dropped, blank is no name', () => {
    for (const clean of [hostCleanName, clientCleanName]) {
      expect(clean('x'.repeat(NAME_MAX))).toBe('x'.repeat(NAME_MAX))
      expect(clean('x'.repeat(NAME_MAX + 1))).toBe(`${'x'.repeat(NAME_MAX - 1)}…`)
      expect(clean('x'.repeat(NAME_MAX - 1) + '\u0007x')).toBe('x'.repeat(NAME_MAX))
      expect(clean('x'.repeat(NAME_MAX) + '\u0007x')).toBe(`${'x'.repeat(NAME_MAX - 1)}…`)
      expect(Array.from(clean('😀'.repeat(NAME_MAX + 1))!).length).toBe(NAME_MAX)
      expect(clean('😀'.repeat(NAME_MAX + 1))).toBe(`${'😀'.repeat(NAME_MAX - 1)}…`)
      expect(clean('👨\u200d👩\u200d👧')).toBe('👨\u200d👩\u200d👧')
      expect(clean('می\u200cخواهم')).toBe('می\u200cخواهم')
      expect(clean('a\u200bb\u200ec\u200fd\ufeffe\u061cf')).toBe('abcdef')
      expect(clean('\u2066a\u2069')).toBe('a')
      expect(clean('a\u0085b\u007fc')).toBe('abc')
      expect(clean('a\u2028b\u2029c\td')).toBe('a b c d')
      expect(clean('  a   b  ')).toBe('a b')
      expect(clean('a\u{E0041}b')).toBe('a\u{E0041}b')
      for (const blank of ['', ' ', '\u0007', '\t \n', '\u200b', '\u202e', undefined]) expect(clean(blank)).toBeUndefined()
    }
  })
})

describe('the health banner', () => {
  it.each([
    [en, 'outside the member session scope', 'unknown session scope', 'configuration and connection state are unknown', 'the host tool registry is unavailable'],
    [zh, '不在成员会话作用域', '会话作用域未知', '配置与连接状态未知', '宿主工具注册表不可用'],
  ])('distinguishes known scope gaps, unknown scopes and unknown MCP configuration in each language', async (dictionary, gap, unknown, config, registry) => {
    const translate = ((key: string, values?: Record<string, string>) => Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace('{'+name+'}', value), (dictionary as Record<string, string>)[key] ?? key)) as never
    serve([
      { code: 'extra-tool-unresolved', team: 'ops', title: 'known_tool', reason: 'not-in-session-scope', detail: 'session-m1' },
      { code: 'extra-tool-unresolved', team: 'ops', title: 'pending_tool', reason: 'session-scope-unknown', detail: 'session-m2' },
      { code: 'extra-tool-unresolved', team: 'ops', title: 'server', reason: 'mcp-server-unregistered', detail: 'server_tool' },
      { code: 'extra-tool-unresolved', team: 'ops', title: 'unverified_tool', reason: 'tool-registry-unavailable', detail: 'session-m3' },
    ])
    render(<TeamHealthBanner t={translate} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(gap)
    expect(alert.textContent).toContain(unknown)
    expect(alert.textContent).toContain(config)
    expect(alert.textContent).toContain(registry)
    expect(alert.textContent).toContain('session-m1')
    expect(alert.textContent).toContain('session-m2')
    expect(alert.textContent).not.toContain('unconfigured MCP server')
  })

  it('says how many problems and what they are, with the team', async () => {
    serve([{ code: 'router-not-loaded', team: 'ops', session: 'session-a0000000aaaa' }, { code: 'ticket-quiet', team: 'docs', title: '写文档', minutes: 75 }])
    render(<TeamHealthBanner t={t} />)
    expect((await screen.findByRole('alert')).textContent).toContain('2')
    expect(screen.getByText(/ops：Router session a0000000/)).toBeTruthy()
    expect(screen.getByText(/docs：Ticket “写文档” has had no activity for 75 minutes/)).toBeTruthy()
  })
  it('shows unresolved extraTools missing MCP server and missing tool health rows (#920)', async () => {
    serve([
      { code: 'extra-tool-unresolved', team: 'ops', title: 'workbench-market', reason: 'mcp-server-unregistered', detail: 'mcp__workbench-market__dataset_list' },
      { code: 'extra-tool-unresolved', team: 'ops', title: 'ghost_tool', reason: 'tool-not-registered', detail: '宿主未注册该工具' },
    ])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：extraTools MCP server workbench-market has no registered tools/)).toBeTruthy()
    expect(screen.getByText(/ops：extraTools entry ghost_tool is not registered/)).toBeTruthy()
  })
  it('says a router\'s turn failed, and why', async () => {
    serve([{ code: 'router-turn-failed', team: 'ops', session: 'session-a0000000aaaa', detail: 'GoUsageLimitError: usage limit reached' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：Router session a0000000's last turn failed \(GoUsageLimitError: usage limit reached\)/)).toBeTruthy()
  })
  it('#1502: says a sleeping member whose wake failed, with the reason', async () => {
    serve([{ code: 'member-wake-refused', team: 'ops', session: 'session-9b542ad3aaaa', name: 'open-a2a-net-开发 (9b542ad3)', detail: 'memory-budget' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：Session open-a2a-net-开发 \(9b542ad3\) is asleep, and waking it for work failed \(memory-budget\)/)).toBeTruthy()
  })
  it('#1512: says a sleeping member whose wake is held in the queue, with the reason', async () => {
    serve([{ code: 'member-wake-held', team: 'ops', session: 'session-9b542ad3aaaa', name: 'open-a2a-net-开发 (9b542ad3)', detail: 'memory-budget' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：Session open-a2a-net-开发 \(9b542ad3\) is asleep, and waking it for work is held in the wake queue because host memory is over the wake budget \(memory-budget\)/)).toBeTruthy()
    // #1524: it says the guard checks the wake again, not that the member wakes, and what to do about a large log.
    // Review of #1533 (nit 3): the whole line, so no promise of a wake can be added or swapped in.
    expect(healthLine({ code: 'member-wake-held', team: 'ops', session: 'session-9b542ad3aaaa', name: 'open-a2a-net-开发 (9b542ad3)', detail: 'memory-budget' }, t)).toBe('ops：Session open-a2a-net-开发 (9b542ad3) is asleep, and waking it for work is held in the wake queue because host memory is over the wake budget (memory-budget), so its work may still be waiting for it. Once host memory falls, the wake guard checks the wake again: if its log is too large to replay (heap-expansion, log-too-large), the wake is still refused, so rotate the log first. You can also ask the router to reassign a member\'s work to a loaded member')
  })
  it('says of a session that is not loaded that nothing can wake it, why that may be, and what to do, as the reminder card does', async () => {
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    const why = 'is not loaded and cannot be woken (for example, it left the network, its log is gone, or its log is too large)'
    expect(healthLine({ code: 'router-not-loaded', team: 'ops', session: 'session-a0000000aaaa' }, t)).toBe(`ops：Router session a0000000 ${why}, so requests cannot reach it. Have it join again, or give the team another router`)
    expect(healthLine({ code: 'member-not-loaded', team: 'ops', session: 'session-a0000000aaaa' }, t)).toBe(`ops：Member session a0000000 ${why}, so tickets cannot reach it. Have it join again, or ask the router to reassign`)
    for (const [code, key] of [['router-not-loaded', 'team.healthRouter'], ['member-not-loaded', 'team.healthMember']] as const) {
      expect(zh[key].replaceAll('{session}', 'session-a')).toBe(problemText({ code, session: 'session-a' }))
    }
  })
  it('#1524: the zh banner for a held wake is the reminder card\'s text, so the two cannot drift apart', async () => {
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    const row = { code: 'member-wake-held', session: 'session-a', detail: 'memory-budget' }
    const zhLine = zh['team.healthWakeHeld'].replaceAll('{session}', 'session-a').replaceAll('{detail}', 'memory-budget')
    expect(zhLine).toBe(problemText(row as never))
    expect(zhLine).not.toMatch(/自动接着唤醒/)
    expect(zhLine).toContain('时仍会被拒，要先轮转它的日志')
  })
  it('#1510: says the parts of a split declared deliverables that differ, and the router integrates them', async () => {
    serve([{ code: 'deliverable-conflict', team: 'ops', ticketId: 'aedfbf365a61', title: '文档与审校', detail: 'manual.md → requester（member）; review.md → reviewer（member-two）', archiveAt: '2026-11-27T00:00:00.002Z' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText('ops：The parts of split ticket “文档与审校” declared deliverables that differ in result, recipient or member (manual.md → requester（member）; review.md → reviewer（member-two）): '
      + 'the router integrates them by sending the final result with superagent_reply (purpose result, with this ticket\'s ticket_id and the integrated deliverable), and the deliverables table records it when every part came from one member. '
      + 'The router has to integrate them before state retention archives the parent, from about 2026-11-27 00:00 UTC (superagentStateKeepDays, 2 days by default, after the parent ended)')).toBeTruthy()
  })
  it('#1534: says it in Chinese with the archive time, says nothing of an archive when none comes, and shows whole items', async () => {
    const translate = ((key: string, values?: Record<string, string>) => Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace('{'+name+'}', value), (zh as Record<string, string>)[key] ?? key)) as never
    const items = ['a', 'b', 'c'].map(c => `${c.repeat(100)} → owner（member）`)
    serve([
      { code: 'deliverable-conflict', team: 'ops', ticketId: 'aedfbf365a61', title: '文档与审校', detail: 'manual.md → requester（member）; review.md → reviewer（member-two）', archiveAt: '2026-11-27T00:00:00.002Z' },
      { code: 'deliverable-conflict', team: 'docs', ticketId: 'bedfbf365a61', title: '附录', detail: items.join('; ') },
    ])
    render(<TeamHealthBanner t={translate} />)
    const said = '要总工整合：总工用 superagent_reply 发最终结果（purpose 为 result，带这张工单的 ticket_id 和整合后的 deliverable）；各子单出自同一成员时，交付表记下整合后的交付'
    expect(await screen.findByText('ops：拆分工单「文档与审校」的各子单声明的交付在结果、收件方或成员上不一致（manual.md → requester（member）; review.md → reviewer（member-two）），'
      + `${said}。父单结束满保留期（superagentStateKeepDays，默认 2 天）后会归档，约 2026-11-27 00:00 UTC 起，整合要在这之前做`)).toBeTruthy()
    // Two whole items fit in 240 characters; the third is marked, not cut in the middle. The card carries it.
    expect(screen.getByText(`docs：拆分工单「附录」的各子单声明的交付在结果、收件方或成员上不一致（${items[0]}; ${items[1]}; …），${said}`)).toBeTruthy()
  })
  it('says how many tickets are queued and what they wait for', async () => {
    serve([{ code: 'tickets-queued', team: 'ops', reason: 'member-busy', session: 'session-a0000000aaaa', count: 3, minutes: 90, title: 'R1 整改' }, { code: 'tickets-queued', team: 'ops', reason: 'no-repo-member', repo: 'acme/widgets', count: 1, minutes: 70, title: '修文档' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：3 ticket\(s\) queued for over 90 minutes \(oldest: “R1 整改”\): waiting for member a0000000/)).toBeTruthy()
    expect(screen.getByText(/only members working in acme\/widgets can take them, and the team has none/)).toBeTruthy()
  })
  it('owner decision card 2026-11-23: names the member when the host has a name, the short id only when it has none', async () => {
    serve([{ code: 'member-not-loaded', team: 'ops', session: 'session-9b542ad3aaaa', name: 'open-a2a-net-开发 (9b542ad3)' }, { code: 'tickets-queued', team: 'docs', reason: 'member-busy', session: 'session-9b542ad3aaaa', name: 'open-a2a-net-开发 (9b542ad3)', count: 6, minutes: 63, title: '设计 issue' }, { code: 'router-not-loaded', team: 'qa', session: 'session-c0000000cccc' }])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：.*open-a2a-net-开发 \(9b542ad3\)/)).toBeTruthy()
    expect(screen.getByText(/docs：.*waiting for member open-a2a-net-开发 \(9b542ad3\)/)).toBeTruthy()
    expect(screen.getByText(/qa：Router session c0000000/)).toBeTruthy()
  })
  it('follow-up of the #846 review: a member name is shown without control characters and at most 120 long', async () => {
    serve([
      { code: 'member-not-loaded', team: 'ops', session: 'session-9b542ad3aaaa', name: 'ab\u0007c\u202ed\nline2' },
      { code: 'member-not-loaded', team: 'docs', session: 'session-9b542ad3aaaa', name: 'y'.repeat(400) },
      { code: 'member-not-loaded', team: 'qa', session: 'session-9b542ad3aaaa', name: '\u0007\u202e' },
    ])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：.*abcd line2/)).toBeTruthy()
    // Anchored on both sides: exactly 119 characters and the ellipsis, so a limit of 121 or 119 fails too.
    expect(screen.getByText(/docs：.*[^y]y{119}…[^y]/)).toBeTruthy()
    expect(screen.getByText(/qa：.*9b542ad3/)).toBeTruthy()
    const all = document.body.textContent ?? ''
    expect(/[\u0007\u202e]/.test(all)).toBe(false)
    expect(/y{121}/.test(all)).toBe(false)
  })
  it('shows undelivered request replies to local and remote proposers (#1019)', async () => {
    serve([
      { code: 'reply-undelivered', team: 'ops', session: 'session-a0000000aaaa', count: 2 },
      { code: 'reply-undelivered', team: 'ops', session: 'far/abcd1234@0badf00d', count: 1 },
    ])
    render(<TeamHealthBanner t={t} />)
    expect(await screen.findByText(/ops：2 request reply\(ies\) to a0000000 have not been delivered yet/)).toBeTruthy()
    expect(screen.getByText(/ops：1 request reply\(ies\) to far\/abcd1234@0badf00d have not been delivered yet/)).toBeTruthy()
  })
  it('shows nothing when the teams are healthy', async () => {
    serve([])
    render(<TeamHealthBanner t={t} />)
    await new Promise(r => setTimeout(r, 20))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
