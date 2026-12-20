// @vitest-environment node
/** #1510 item 3: the parts of a split that declared different deliverables are on team health while the router can integrate them. */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { problemText, type HealthProblem } from '../../src/superagent/host/health-reminders.ts'

const MANUAL = { result: 'manual.md', to: 'requester' }
const REVIEW = { result: 'review.md', to: 'reviewer' }

type Declared = { result: string; to: string }
/**
 * A split whose parts have all reported ready: two parts, the first declaring `first`, the second `second` (none when
 * undefined), and a third part by `member-three` declaring `third` when given; state retention keeps `keepDays` days.
 */
async function reportedSplit(prefix: string, second: Declared | undefined, opts: { first?: Declared; third?: Declared; keepDays?: number; title?: string; names?: Record<string, string> } = {}) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const told: Array<{ session: string; text: string }> = []
  const warned: string[] = []
  const local = ['router', 'member', 'member-two', ...(opts.third !== undefined ? ['member-three'] : []), 'observer']
  const h = new SuperagentHost({ home: mkdtempSync(join(tmpdir(), prefix)), canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
    canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn(...args: unknown[]) { warned.push(args.map(String).join(' ')) } },
    deliverToSession: (session: string, text: string) => { told.push({ session, text }); return true }, interval: () => () => {}, sessionLoaded: () => true,
    now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }), stateKeepDays: opts.keepDays ?? 2,
    sessionName: (id: string) => opts.names?.[id] ?? id } as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('请分成两项：甲写文档；乙写审校说明') as { triggerId: string }
  h.pass()
  const split = splitRequest(h, { trigger_id: asked.triggerId, title: opts.title ?? '文档与审校', scope: '文档与审校', reason: 'r', rules: ['deps'], asked: '请分成两项',
    parts: [{ title: '甲：文档', scope: '写文档', member: 'member' }, { title: '乙：审校', scope: '写审校说明', member: 'member-two' },
      ...(opts.third !== undefined ? [{ title: '丙：附录', scope: '写附录', member: 'member-three' }] : [])] }) as { ok: boolean; ticket_id: string; parts: string[] }
  expect(split.ok).toBe(true)
  const parent = split.ticket_id, [first, next, last] = split.parts as [string, string, string | undefined]
  await vi.waitFor(() => {
    expect(h.executor.bindingFor('member', first)).toBeDefined()
    expect(h.executor.bindingFor('member-two', next)).toBeDefined()
    if (last !== undefined) expect(h.executor.bindingFor('member-three', last)).toBeDefined()
  })
  expect(h.report('member', { state: 'ready', summary: 'member final', deliverable: opts.first ?? MANUAL }, first)).toMatchObject({ ok: true, deliveryPending: true })
  h.pass()
  expect(h.report('member-two', { state: 'ready', summary: 'member-two final', ...(second !== undefined ? { deliverable: second } : {}) }, next)).toMatchObject({ ok: true })
  h.pass()
  if (last !== undefined) {
    expect(h.report('member-three', { state: 'ready', summary: 'member-three final', deliverable: opts.third }, last)).toMatchObject({ ok: true })
    h.pass()
  }
  expect(h.store.tickets.get(parent)?.ended?.outcome).toBe('completed')
  const rows = (): HealthProblem[] => h.health().filter(p => p.code === 'deliverable-conflict')
  const look = (): void => { (h as unknown as { healthReminders: { tick(p: readonly HealthProblem[], at: number): void } }).healthReminders.tick(h.health().filter(p => p.code !== 'ticket-orphaned'), clock.at) }
  const retain = (): void => { (h as unknown as { stateRetentionTick: () => void }).stateRetentionTick() }
  return { h, clock, told, warned, parent, first, next, rows, look, retain }
}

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
      + `。父单结束满保留期（superagentStateKeepDays，默认 2 天）后会连同子单归档，约 ${archiveAt.slice(0, 16).replace('T', ' ')} UTC 起，整合要在这之前做`)
  })

  it('names the members when only they differ: the same result and recipient from two members is a conflict (review of #1534, B1)', async () => {
    const s = await reportedSplit('sa-conflict-health-members-', MANUAL)
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    expect(s.rows()[0]!.detail).toBe('manual.md → requester（member）; manual.md → requester（member-two）')
  })

  it('keeps the text within a decision card, so long declarations still reach the owner after the observer\'s hour (review of #1534, B2)', async () => {
    const long = (c: string): Declared => ({ result: c.repeat(480), to: c.toUpperCase().repeat(180) })
    const s = await reportedSplit('sa-conflict-health-long-', long('b'), { first: long('a'), third: long('c'), title: '长'.repeat(1500), names: { 'member-three': '名'.repeat(900) } })
    const [row] = s.rows()
    // Every member stays named however long the others' declarations are.
    for (const member of ['member', 'member-two']) expect(row!.detail).toContain(`（${member}）`)
    expect(row!.detail).toContain(`（${'名'.repeat(30)}…`)
    // Each item is clipped (clip adds how many characters it left out).
    expect(row!.detail!.length).toBeLessThan(800)
    s.look()
    expect(s.told.filter(m => m.session === 'observer' && m.text.includes('拆分工单'))).toHaveLength(1)
    s.clock.at += 61 * 60_000
    s.look()
    const cards = s.h.decisionCards().filter(c => c.source === 'health' && String(c.question).includes('拆分工单'))
    expect(cards).toHaveLength(1)
    expect(String(cards[0]!.question)).toContain('（观察者一小时内没有处理）')
  })

  it('says nothing of an archive when state retention does not run (superagentStateKeepDays 0), since none comes (review of #1534, B3)', async () => {
    const s = await reportedSplit('sa-conflict-health-keep-all-', REVIEW, { keepDays: 0 })
    const [row] = s.rows()
    expect(row).toBeDefined()
    expect(row!.archiveAt).toBeUndefined()
    expect(problemText(row!)).not.toContain('归档')
  })

  it('leaves out a split whose ancestry cannot be read, not the rest of the team\'s health, and says why in the log (review of #1534, S2)', async () => {
    const s = await reportedSplit('sa-conflict-health-damaged-', REVIEW)
    const root = vi.spyOn(s.h as unknown as { deliveryRoot: (id: string) => string }, 'deliveryRoot').mockImplementation(() => { throw new Error('split ancestry cycle') })
    expect(() => s.h.health()).not.toThrow()
    expect(s.rows()).toEqual([])
    expect(s.warned.some(w => w.includes(s.parent) && w.includes('split ancestry cycle'))).toBe(true)
    root.mockRestore()
    expect(s.rows()).toHaveLength(1)
  })

  it('goes once the router integrates the declarations', async () => {
    const s = await reportedSplit('sa-conflict-health-integrated-', REVIEW)
    expect(s.rows()).toHaveLength(1)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true })
    expect(s.h.deliverables.integration(s.parent)).toBeDefined()
    expect(s.rows()).toEqual([])
    // An A2A request's integrated result waits for the task to be answered; the declarations stay pending until then, but the
    // router has integrated them and the row stays gone.
    const unsettled = vi.spyOn(s.h as unknown as { deliveryResultSettled: (parent: unknown) => boolean }, 'deliveryResultSettled').mockReturnValue(false)
    expect(s.h.deliverables.conflicts()).toEqual([{ deliverableId: s.parent, code: 'declaration-conflict' }])
    expect(s.rows()).toEqual([])
    unsettled.mockRestore()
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
})
