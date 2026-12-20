// @vitest-environment node
/**
 * #1542: a split part that follows a pull request reports ready again after each review, with the same declaration. Each
 * report used to leave one more pending declaration in the delivery ledger, and at 100 every ready report with a
 * deliverable, from any member, was refused as "delivery ledger unavailable".
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DeliverableBook, PENDING_DELIVERY_LIMIT, type ReadyDelivery } from '../../src/superagent/host/deliverables.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const ROOT = 'b1234567000000000000000000000000', PART = 'c1234567000000000000000000000000', OTHER = 'd1234567000000000000000000000000'
const ROOT2 = 'e1234567000000000000000000000000'
const declared = (over: Partial<ReadyDelivery> = {}): ReadyDelivery => ({ deliverableId: ROOT, ticketIds: [ROOT, PART], team: 'primary', memberSession: 'member', seatId: 'seat-one',
  start: '2026-11-25T00:00:00.000Z', at: '2026-11-25T01:00:00.000Z', assignmentId: 'assignment-1', reportingTicket: PART, input: { result: 'PR #41', to: 'owner' }, reworkEvents: [], ...over })
const book = () => new DeliverableBook(join(mkdtempSync(join(tmpdir(), 'sa-repeats-')), 'deliverables.json'))
const shape = (b: DeliverableBook) => b.pendingFor(ROOT).map(p => [p.reportingTicket, p.input.result, p.at])

describe('the delivery ledger keeps one pending copy of a repeated declaration (#1542)', () => {
  it('settle drops the older copies its reporting ticket made of the same declaration, and nothing else', () => {
    const b = book()
    b.prepare(declared())
    b.prepare(declared({ reportingTicket: OTHER, ticketIds: [ROOT, OTHER], at: '2026-11-25T01:30:00.000Z' }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z', assignmentId: 'assignment-2' }))
    b.prepare(declared({ input: { result: 'PR #41, rebased', to: 'owner' }, at: '2026-11-25T02:30:00.000Z' }))
    b.prepare(declared({ memberSession: 'member-two', at: '2026-11-25T02:45:00.000Z' }))
    b.prepare(declared({ input: { result: 'PR #41', to: 'router' }, at: '2026-11-25T02:50:00.000Z' }))
    b.prepare(declared({ deliverableId: ROOT2, ticketIds: [ROOT2, PART], at: '2026-11-25T02:55:00.000Z' }))
    const last = b.prepare(declared({ at: '2026-11-25T03:00:00.000Z', assignmentId: 'assignment-3' }))
    expect(b.pendingFor(ROOT)).toHaveLength(7)
    b.settle(last)
    expect(shape(b)).toEqual([
      [OTHER, 'PR #41', '2026-11-25T01:30:00.000Z'],
      [PART, 'PR #41, rebased', '2026-11-25T02:30:00.000Z'],
      [PART, 'PR #41', '2026-11-25T02:45:00.000Z'],
      [PART, 'PR #41', '2026-11-25T02:50:00.000Z'],
      [PART, 'PR #41', '2026-11-25T03:00:00.000Z'],
    ])
    expect(b.pendingFor(ROOT).map(p => p.memberSession === 'member-two' || p.input.to === 'router')).toEqual([false, false, true, true, false])
    expect(b.pendingFor(ROOT2)).toHaveLength(1)
    expect(b.pendingFor(ROOT).at(-1)!.assignmentId).toBe('assignment-3')
    b.settle('no-such-intent')
    expect(b.pendingFor(ROOT)).toHaveLength(5)
  })

  it('recovery keeps the newest witnessed copy, so a ledger a host filled before the fix shrinks', () => {
    const b = book()
    const ids = [1, 2, 3].map(h => b.prepare(declared({ at: `2026-11-25T0${String(h)}:00:00.000Z` })))
    const unwitnessed = b.prepare(declared({ at: '2026-11-25T04:00:00.000Z' }))
    b.recover(p => p.intentId === unwitnessed ? null : false)
    expect(shape(b)).toEqual([[PART, 'PR #41', '2026-11-25T03:00:00.000Z']])
    expect(b.pendingFor(ROOT)[0]!.intentId).toBe(ids[2])
  })

  it('recovery leaves the copies of a root the router has integrated and the host has not projected yet: the integration names them', () => {
    const b = book()
    b.prepare(declared({ at: '2026-11-25T01:00:00.000Z' }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z' }))
    b.prepareIntegration({ root: ROOT, children: [PART, OTHER], declarations: b.pendingFor(ROOT), by: 'router', at: '2026-11-25T05:00:00.000Z',
      input: { result: 'PR #41', to: 'owner' }, text: 'integrated', splitVersion: 'a'.repeat(64) })
    b.recover(() => false)
    expect(b.pendingFor(ROOT)).toHaveLength(2)
    expect(JSON.stringify(b.pendingFor(ROOT))).toBe(JSON.stringify(b.integration(ROOT)!.declarations))
  })

  it('recovery completes the copy it kept, with that copy\'s time', () => {
    const b = book()
    b.prepare(declared({ deliverableId: PART, ticketIds: [PART], at: '2026-11-25T01:00:00.000Z' }))
    b.prepare(declared({ deliverableId: PART, ticketIds: [PART], at: '2026-11-25T02:00:00.000Z' }))
    // A single ticket's ready is completed at the next recovery, so its copies only build up while recovery waits.
    b.recover(() => true)
    expect(b.list()).toMatchObject([{ deliverableId: PART, window: { end: '2026-11-25T02:00:00.000Z' }, memberWindow: null }])
  })
})

type Declared = { result: string; to: string }

async function split(prefix: string, members: string[]) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const home = mkdtempSync(join(tmpdir(), prefix))
  const local = ['router', ...new Set(members), 'observer']
  const deps = { home, canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
    canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn() {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true,
    now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }) }
  const h = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('请分成几项：各写一部分') as { triggerId: string }
  h.pass()
  const out = splitRequest(h, { trigger_id: asked.triggerId, title: '分项工作', scope: '分项工作', reason: 'r', rules: ['deps'], asked: '请分成几项',
    parts: members.map((member, i) => ({ title: `part ${String(i + 1)}`, scope: `scope ${String(i + 1)}`, member })) }) as { ok: boolean; ticket_id: string; parts: string[] }
  expect(out.ok).toBe(true)
  for (const [i, member] of members.entries()) await vi.waitFor(() => { expect(h.executor.bindingFor(member, out.parts[i]!)).toBeDefined() })
  /** The part follows a pull request, so a ready report leaves it open for the next one, as after a failed review. */
  const follow = (i: number): void => { h.engine.bindThread(out.parts[i]!, { source: 'github', id: `fixture/widgets/pull/${String(i + 1)}` } as never, true) }
  const ready = (i: number, deliverable: Declared): Record<string, unknown> => {
    const r = h.report(members[i]!, { state: 'ready', summary: `${members[i]!} ready`, deliverable }, out.parts[i]!) as Record<string, unknown>
    h.pass()
    return r
  }
  return { h, parent: out.ticket_id, parts: out.parts, follow, ready }
}

describe('a split part that reports the same declaration again (#1542)', () => {
  it('holds one pending declaration however often it reports ready', async () => {
    const s = await split('repeats-host-', ['member', 'member-two'])
    s.follow(0)
    expect(s.ready(1, { result: 'PR #42', to: 'owner' })).toMatchObject({ ok: true })
    for (let k = 0; k < 3; k++) expect(s.ready(0, { result: 'PR #41', to: 'owner' })).toMatchObject({ ok: true })
    const pending = s.h.deliverables.pendingFor(s.parent)
    expect(pending.map(p => [p.reportingTicket, p.input.result])).toEqual([[s.parts[1], 'PR #42'], [s.parts[0], 'PR #41']])
    // The copy kept is the latest report's.
    expect(Date.parse(pending[1]!.at)).toBeGreaterThan(Date.parse(pending[0]!.at))
  })

  it('a full ledger refuses a ready report saying it is full and who settles it, not that it is unavailable', async () => {
    const s = await split('repeats-full-', ['member', 'member-two'])
    s.follow(0)
    for (let k = 0; k < PENDING_DELIVERY_LIMIT; k++) expect(s.ready(0, { result: `PR #41, version ${String(k)}`, to: 'owner' })).toMatchObject({ ok: true })
    expect(s.h.deliverables.pendingFor(s.parent)).toHaveLength(PENDING_DELIVERY_LIMIT)
    const refused = s.ready(1, { result: 'PR #42', to: 'owner' })
    expect(refused).toMatchObject({ ok: false, code: 'deliverable-storage' })
    expect(refused.error).toBe(`the delivery ledger is full: ${String(PENDING_DELIVERY_LIMIT)} final-delivery declarations wait for their split's parent ticket to complete, `
      + 'or, where they conflict, for the router to integrate them; report not accepted. Ask the router to finish or integrate those splits '
      + '(the team state\'s deliverableConflicts lists the conflicting ones), then report again')
    // The same report without a deliverable is not held up by the ledger.
    expect(s.h.report('member-two', { state: 'working', summary: 'still on it' }, s.parts[1]!)).toMatchObject({ ok: true })
  })
})
