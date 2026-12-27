// @vitest-environment node
/** #1510 item 3: the parts of a split that declared different deliverables are on team health while the router can integrate them. */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { problemText, type HealthProblem } from '../../src/superagent/host/health-reminders.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'

const MANUAL = { result: 'manual.md', to: 'requester' }
const REVIEW = { result: 'review.md', to: 'reviewer' }

type Declared = { result: string; to: string }
/**
 * One part of a split: its member, and what its ready reports declare (nothing when undefined). A list makes one ready
 * report per entry while the part follows a pull request, as a part does until its pull request ends: each report declares
 * again (review of #1534, round two, B2).
 */
type Part = { member: string; declared?: Declared | readonly Declared[] }

/**
 * A split whose parts have all reported ready, on a host whose state retention keeps `keepDays` days. `again` splits another
 * request on the same host the same way.
 */
async function splitOf(prefix: string, parts: readonly Part[], opts: { keepDays?: number; title?: string; names?: Record<string, string> } = {}) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const told: Array<{ session: string; text: string }> = []
  const warned: string[] = []
  const local = ['router', ...new Set(parts.map(p => p.member)), 'observer']
  const h = new SuperagentHost({ home: mkdtempSync(join(tmpdir(), prefix)), canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
    canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn(...args: unknown[]) { warned.push(args.map(String).join(' ')) } },
    deliverToSession: (session: string, text: string) => { told.push({ session, text }); return true }, interval: () => () => {}, sessionLoaded: () => true,
    now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }), stateKeepDays: opts.keepDays ?? 2,
    sessionName: (id: string) => opts.names?.[id] ?? id } as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const again = async (list: readonly Part[], title = opts.title ?? '文档与审校') => {
    const asked = h.request('请分成几项：各写一部分') as { triggerId: string }
    h.pass()
    const split = splitRequest(h, { trigger_id: asked.triggerId, title, scope: title, reason: 'r', rules: ['deps'], asked: '请分成几项',
      parts: list.map((p, i) => ({ title: `part ${String(i + 1)}`, scope: `scope ${String(i + 1)}`, member: p.member })) }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(split.ok).toBe(true)
    for (const [i, p] of list.entries()) {
      const id = split.parts[i]!
      await vi.waitFor(() => { expect(h.executor.bindingFor(p.member, id)).toBeDefined() })
      const declared = p.declared === undefined ? [undefined] : Array.isArray(p.declared) ? p.declared : [p.declared as Declared]
      const pr = { source: 'github', id: `fixture/widgets/pull/${id}` }
      if (declared.length > 1) h.engine.bindThread(id, pr as never, true)
      for (const deliverable of declared) {
        expect(h.report(p.member, { state: 'ready', summary: `${p.member} final`, ...(deliverable !== undefined ? { deliverable } : {}) }, id)).toMatchObject({ ok: true })
        h.pass()
      }
      if (declared.length > 1) {
        h.engine.threadClosed(pr as never, 'merged', new Date(clock.at + tick++).toISOString())
        h.pass()
      }
    }
    expect(h.store.tickets.get(split.ticket_id)?.ended?.outcome).toBe('completed')
    return { parent: split.ticket_id, ids: split.parts }
  }
  const { parent, ids } = await again(parts)
  const rows = (): HealthProblem[] => h.health().filter(p => p.code === 'deliverable-conflict')
  const look = (): void => { (h as unknown as { healthReminders: { tick(p: readonly HealthProblem[], at: number): void } }).healthReminders.tick(h.health().filter(p => p.code !== 'ticket-orphaned'), clock.at) }
  const retain = (): void => { (h as unknown as { stateRetentionTick: () => void }).stateRetentionTick() }
  const ownerCards = () => h.decisionCards().filter(c => c.source === 'health' && String(c.question).includes('拆分工单'))
  return { h, clock, told, warned, parent, ids, first: ids[0]!, next: ids[1]!, rows, look, retain, ownerCards, again }
}

/**
 * Two parts, by `member` declaring `first` (manual.md by default) and by `member-two` declaring `second` (nothing when
 * undefined), and a third by `member-three` declaring `third` when given.
 */
const reportedSplit = (prefix: string, second: Declared | undefined, opts: { first?: Declared; third?: Declared; keepDays?: number; title?: string; names?: Record<string, string> } = {}) =>
  splitOf(prefix, [{ member: 'member', declared: opts.first ?? MANUAL }, { member: 'member-two', declared: second }, ...(opts.third !== undefined ? [{ member: 'member-three', declared: opts.third }] : [])], opts)

describe('#1510 item 3: a split conflict the router has not integrated is on team health', () => {
  it('names the split, each declared deliverable with its member, and when retention archives the parent, in the words the observer and the owner read', async () => {
    const s = await reportedSplit('sa-conflict-health-row-', REVIEW)
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    const rows = s.rows()
    const parent = s.h.store.tickets.get(s.parent)!
    const archiveAt = new Date(Date.parse(parent.ended!.at) + 2 * 86_400_000).toISOString()
    expect(rows).toEqual([{ code: 'deliverable-conflict', ticketId: s.parent, title: parent.title, detail: 'manual.md → requester（member）; review.md → reviewer（member-two）', archiveAt }])
    expect(problemText(rows[0]!)).toBe(`拆分工单「${parent.title}」的各子单声明的交付在结果、收件方或成员上不一致（manual.md → requester（member）; review.md → reviewer（member-two）），要总工整合：`
      + '总工用 superagent_reply 发最终结果（purpose 为 result，带这张工单的 ticket_id 和整合后的 deliverable）；各子单出自同一成员时，交付表记下整合后的交付'
      + `。父单结束满保留期（superagentStateKeepDays，默认 2 天）后会归档，约 ${archiveAt.slice(0, 16).replace('T', ' ')} UTC 起，整合要在这之前做`)
  })

  it('names the members when only they differ: the same result and recipient from two members is a conflict (review of #1534, B1)', async () => {
    const s = await reportedSplit('sa-conflict-health-members-', MANUAL)
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    expect(s.rows()[0]!.detail).toBe('manual.md → requester（member）; manual.md → requester（member-two）')
  })

  it('keeps the text within a decision card, so long declarations still reach the owner after the observer\'s hour: six items at most, each part\'s latest first, and how many more (review of #1534, B2 and round two)', async () => {
    // Six parts, every declaration and name at its limit; the first three parts declare again with another result while they
    // follow a pull request, so there are nine declarations.
    const long = (c: string): Declared => ({ result: c.repeat(500), to: c.toUpperCase().repeat(200) })
    const members = ['member', 'member-two', 'member-three', 'member-four', 'member-five', 'member-six']
    const parts = members.map((member, i): Part => ({ member, declared: i < 3 ? [long('abcdef'[2 * i]!), long('abcdef'[2 * i + 1]!)] : long('ghi'[i - 3]!) }))
    const s = await splitOf('sa-conflict-health-long-', parts, { title: '长'.repeat(1500), names: Object.fromEntries(members.map(m => [m, '名'.repeat(900)])) })
    const items = s.rows()[0]!.detail!.split('; ')
    // Each part's latest declaration, each item clipped (clip adds how many characters it left out), then how many more.
    expect(items.map(item => item[0])).toEqual(['b', 'd', 'f', 'g', 'h', 'i', '…'])
    for (const item of items.slice(0, 6)) {
      expect(item).toMatch(/^([a-i])\1{79}… \(420 more characters\) → ([A-I])\2{39}… \(160 more characters\)（/)
      expect(item.endsWith(`（${'名'.repeat(30)}… (90 more characters)）`)).toBe(true)
    }
    expect(items[6]).toBe('… (+3)')
    s.look()
    expect(s.told.filter(m => m.session === 'observer' && m.text.includes('拆分工单'))).toHaveLength(1)
    s.clock.at += 61 * 60_000
    s.look()
    const cards = s.ownerCards()
    expect(cards).toHaveLength(1)
    expect(String(cards[0]!.question)).toContain('（观察者一小时内没有处理）')
  })

  it('lists a declaration once when a part declares it again on each ready report while it follows a pull request (review of #1534, round two, B2)', async () => {
    const pr41 = { result: 'PR #41', to: 'owner' }
    const s = await splitOf('sa-conflict-health-again-', [{ member: 'member', declared: [pr41, pr41, pr41] }, { member: 'member-two', declared: { result: 'PR #42', to: 'owner' } }])
    // Recovery keeps one copy of a repeated declaration (#1542), so three reports of PR #41 hold one slot.
    expect(s.h.deliverables.pendingFor(s.parent)).toHaveLength(2)
    expect(s.rows()[0]!.detail).toBe('PR #41 → owner（member）; PR #42 → owner（member-two）')
  })

  it.each([0, 1e9])('says nothing of an archive when state retention does not run (superagentStateKeepDays 0) or its time is past what a date holds (%s), since none comes (review of #1534, B3)', async keepDays => {
    const s = await reportedSplit('sa-conflict-health-keep-all-', REVIEW, { keepDays })
    const [row] = s.rows()
    expect(row).toBeDefined()
    expect(row!.archiveAt).toBeUndefined()
    expect(problemText(row!)).not.toContain('归档')
    expect(s.warned.filter(w => w.includes('left out of team health'))).toEqual([])
  })

  it('leaves out a split whose ancestry cannot be read, not the rest of the team\'s health nor another split\'s row, and says why in the log once (review of #1534, S2 and round two)', async () => {
    const s = await reportedSplit('sa-conflict-health-damaged-', REVIEW)
    const other = await s.again([{ member: 'member', declared: { result: 'appendix.md', to: 'owner' } }, { member: 'member-two', declared: { result: 'index.md', to: 'owner' } }], '附录与索引')
    expect(s.rows().map(r => r.ticketId)).toEqual([s.parent, other.parent])
    const host = s.h as unknown as { deliveryRoot: (id: string) => string }
    const original = host.deliveryRoot.bind(s.h)
    const root = vi.spyOn(host, 'deliveryRoot').mockImplementation((id: string) => { if (s.ids.includes(id)) throw new Error('split ancestry cycle'); return original(id) })
    expect(() => s.h.health()).not.toThrow()
    expect(s.rows().map(r => r.ticketId)).toEqual([other.parent])
    expect(s.warned.filter(w => w.includes(s.parent) && w.includes('split ancestry cycle'))).toHaveLength(1)
    root.mockRestore()
    expect(s.rows()).toHaveLength(2)
  })

  it('goes once the router integrates the declarations', async () => {
    const s = await reportedSplit('sa-conflict-health-integrated-', REVIEW)
    expect(s.rows()).toHaveLength(1)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true })
    expect(s.h.deliverables.integration(s.parent)).toBeDefined()
    expect(s.rows()).toEqual([])
    // The parts came from two members, so the table records no integrated deliverable (`member-attribution-pending`). The result
    // went out with the integration, so the declarations hold no pending slot: the integration keeps them for R5 (#1550). Even
    // with the formal result taken as unsettled, the router's integration keeps the row gone.
    expect(s.h.deliverables.conflicts()).toEqual([])
    expect(s.h.deliverables.integration(s.parent)?.projected).toBe(true)
    expect(new Set(s.h.deliverables.integration(s.parent)?.declarations.map(p => p.memberSession))).toEqual(new Set(['member', 'member-two']))
    const unsettled = vi.spyOn(s.h as unknown as { deliveryResultSettled: (parent: unknown) => boolean }, 'deliveryResultSettled').mockReturnValue(false)
    expect(s.rows()).toEqual([])
    unsettled.mockRestore()
  })

  it('makes no row for the split when a part opened again after the integrated result went out declares again, and lets that declaration go (review of #1576, B1)', async () => {
    const s = await reportedSplit('sa-conflict-health-reopened-integrated-', REVIEW)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true })
    expect(s.h.deliverables.integration(s.parent)?.projected).toBe(true)
    // The owner asks for part 2 again: the router attaches the message to it, and a member takes it up and declares again.
    const follow = s.h.request('第 2 项再改一下') as { triggerId: string }
    s.h.pass()
    expect(routeItem(s.h, { trigger_id: follow.triggerId, kind: 'attach', ticket_id: s.next } as never)).toMatchObject({ ok: true })
    let who: string | undefined
    await vi.waitFor(() => { who = ['member', 'member-two'].find(m => s.h.executor.bindingFor(m, s.next) !== undefined); expect(who).toBeDefined() })
    expect(s.h.report(who!, { state: 'ready', summary: 'part 2 again', deliverable: { result: 'review-v2.md', to: 'reviewer' } }, s.next)).toMatchObject({ ok: true, deliveryUnconfirmed: true })
    s.h.pass()
    expect(s.h.deliverableRows().filter(r => r.deliverableId === s.parent)).toEqual([])
    expect(s.h.deliverables.list().filter(r => r.deliverableId === s.parent)).toEqual([])
    expect(s.h.deliverables.resolve(s.parent)).toBeUndefined()
    // Parts of two members have no row before R5: the new declaration makes none either, and holds no slot.
    expect(s.h.deliverables.pendingFor(s.parent)).toEqual([])
    expect((s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review') as { deliverable?: unknown }).deliverable).toBeUndefined()
  })

  it('makes no row for a split whose result went out as a plain reply when a part opened again declares again (review of #1576, B1)', async () => {
    const s = await reportedSplit('sa-conflict-health-reopened-settled-', REVIEW)
    // The router sends the formal result as a plain reply, with no integration: the declarations stay, in conflict.
    s.h.engine.reply({ purpose: 'result', ticketId: s.parent, text: 'Both parts are done' } as never)
    s.h.pass()
    expect(s.rows()).toEqual([])
    expect(s.h.deliverables.pendingFor(s.parent)).toHaveLength(2)
    // The owner asks for part 2 again: the router attaches the message to it, and a member takes it up and declares again.
    const follow = s.h.request('第 2 项再改一下') as { triggerId: string }
    s.h.pass()
    expect(routeItem(s.h, { trigger_id: follow.triggerId, kind: 'attach', ticket_id: s.next } as never)).toMatchObject({ ok: true })
    let who: string | undefined
    await vi.waitFor(() => { who = ['member', 'member-two'].find(m => s.h.executor.bindingFor(m, s.next) !== undefined); expect(who).toBeDefined() })
    expect(s.h.report(who!, { state: 'ready', summary: 'part 2 again', deliverable: { result: 'review-v2.md', to: 'reviewer' } }, s.next)).toMatchObject({ ok: true, deliveryUnconfirmed: true })
    s.h.pass()
    expect(s.h.deliverableRows().filter(r => r.deliverableId === s.parent)).toEqual([])
    expect(s.h.deliverables.list().filter(r => r.deliverableId === s.parent)).toEqual([])
    expect(s.h.deliverables.resolve(s.parent)).toBeUndefined()
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
  })

  it('tells the observer once, before retention archives the parent, and goes with the parent', async () => {
    const s = await reportedSplit('sa-conflict-health-archived-', REVIEW)
    s.look()
    s.look()
    const notices = s.told.filter(m => m.session === 'observer' && m.text.includes('[superagent health]'))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.text).toContain('各子单声明的交付在结果、收件方或成员上不一致（manual.md → requester（member）; review.md → reviewer（member-two））')
    // Three days on, past the two-day window: the run archives the parent and holds its parts for the next run.
    s.clock.at += 3 * 24 * 3_600_000
    s.retain()
    expect(s.h.store.tickets.get(s.parent)).toBeUndefined()
    expect(s.rows()).toEqual([])
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'late')).toMatchObject({ ok: false, code: 'split' })
  })

  it('says nothing for a split whose parts leave nothing to integrate', async () => {
    const s = await reportedSplit('sa-conflict-health-none-', undefined)
    expect(s.h.deliverables.conflicts()).toEqual([])
    expect(s.rows()).toEqual([])
  })

  it('says nothing once the formal result of the split is settled, since the router can no longer integrate it', async () => {
    const s = await reportedSplit('sa-conflict-health-settled-', REVIEW)
    expect(s.rows()).toHaveLength(1)
    const settled = vi.spyOn(s.h as unknown as { deliveryResultSettled: (parent: unknown) => boolean }, 'deliveryResultSettled').mockReturnValue(true)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'x')).toMatchObject({ ok: false, code: 'settled' })
    expect(s.rows()).toEqual([])
    settled.mockRestore()
    expect(s.rows()).toHaveLength(1)
  })
  it('says nothing while a part is open again, since the router integrates only a completed split', async () => {
    const s = await reportedSplit('sa-conflict-health-reopened-', REVIEW)
    expect(s.rows()).toHaveLength(1)
    s.h.store.atomic(() => { const part = s.h.store.tickets.get(s.next)!; delete (part as { ended?: unknown }).ended; s.h.store.tickets.save(part) })
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    expect(s.rows()).toEqual([])
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'x')).toMatchObject({ ok: false, code: 'split' })
  })

  it('says nothing for a declaration whose report its ticket does not witness, since the router cannot integrate that group', async () => {
    const s = await reportedSplit('sa-conflict-health-unwitnessed-', REVIEW)
    expect(s.rows()).toHaveLength(1)
    s.h.store.atomic(() => { const part = s.h.store.tickets.get(s.next)!; part.inputs = part.inputs.filter(n => !n.id.startsWith('deliverable-intent:')); s.h.store.tickets.save(part) })
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    expect(s.rows()).toEqual([])
  })

  it('caps conflictRowsLeftOut at 256 so distinct health-read errors cannot grow the set without bound', async () => {
    const s = await reportedSplit('sa-conflict-health-cap-', REVIEW)
    const host = s.h as unknown as { deliveryRoot: (id: string) => string }
    const original = host.deliveryRoot.bind(s.h)
    let errNum = 0
    const spy = vi.spyOn(host, 'deliveryRoot').mockImplementation((id: string) => {
      if (s.ids.includes(id)) throw new Error(`err-${String(errNum)}`)
      return original(id)
    })
    try {
      for (errNum = 0; errNum < 270; errNum++) s.h.health()
      expect((s.h as unknown as { conflictRowsLeftOut: Set<string> }).conflictRowsLeftOut.size).toBe(256)
      // Most recent error stays deduplicated on repeat; evicted oldest error warns again if it recurs.
      const beforeRepeat = s.warned.length
      errNum = 269
      s.h.health()
      expect(s.warned.length).toBe(beforeRepeat)
      errNum = 0
      s.h.health()
      expect(s.warned.length).toBe(beforeRepeat + 1)
    } finally {
      spy.mockRestore()
    }
  })
})
