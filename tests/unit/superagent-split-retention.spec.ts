// @vitest-environment node
/** #1505: the tickets a split still needs stay in the team state whatever their age. */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SplitBook } from '../../src/superagent/host/split.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

describe('#1505 SplitBook.needed', () => {
  it('names the parts of a parent still there and of an unreleased cleanup, and nothing else', () => {
    const book = new SplitBook(join(mkdtempSync(join(tmpdir(), 'sa-split-needed-')), 'split.json'))
    book.record('kept', ['kept-1', 'kept-2'], 'asked', '2026-12-01T00:00:00.000Z')
    book.record('gone', ['gone-1'], 'asked', '2026-12-01T00:00:00.000Z')
    book.cleanup('held', 'trigger-held', ['held-1'], ['t-1'], 'failed')
    book.cleanup('gone', 'trigger-orphan', ['orphan-1'], ['t-3'], 'failed')
    book.cleanup('released', 'trigger-released', ['released-1'], ['t-2'], 'failed')
    book.cleanupReleased('trigger-released')
    expect([...book.needed(id => id !== 'gone')].sort()).toEqual(['held-1', 'kept-1', 'kept-2'])
  })
})

describe('#1505 retention holds only what a split still needs', () => {
  it('lets the parts of an ended parent go on the run after the parent, and those of a parent already gone at once', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-split-held-'))
    const host = new SuperagentHost({
      home, stateDir: join(home, 'superagent'), stateKeepDays: 2, now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true, sessionName: (id: string) => id,
      hasTool: () => true, interval: () => () => undefined, teamRoleInPrompt: true, teamRoleResident: () => false,
    } as never)
    cleanupBeforeTempDirs(() => host.stop())
    const internals = host as unknown as {
      store: { tickets: { save: (t: unknown) => void; get: (id: string) => unknown } }
      splits: SplitBook
      stateRetentionTick: () => void
    }
    const old = '2026-12-10T00:00:00.000Z'
    const ticket = (id: string, endedAt?: string) => ({ id, threadKey: `a2a:${id}`, title: id, summary: id, createdAt: old, updatedAt: endedAt ?? old,
      assignments: [], inputs: [], undelivered: [], ...(endedAt !== undefined ? { ended: { at: endedAt, outcome: 'done' } } : {}) })
    internals.store.tickets.save(ticket('open-parent'))
    internals.store.tickets.save(ticket('open-part', old))
    internals.splits.record('open-parent', ['open-part'], 'open split', old)
    internals.store.tickets.save(ticket('ended-parent', old))
    internals.store.tickets.save(ticket('ended-part', old))
    internals.splits.record('ended-parent', ['ended-part'], 'ended split', old)
    internals.store.tickets.save(ticket('orphan-part', old))
    internals.splits.record('gone-parent', ['orphan-part'], 'parent already archived', old)

    internals.stateRetentionTick()
    expect(internals.store.tickets.get('open-part')).toBeDefined()
    expect(internals.store.tickets.get('ended-parent')).toBeUndefined()
    // What is sent for the parent after it ends still reads its parts: they go on the next run, not with the parent.
    expect(internals.store.tickets.get('ended-part')).toBeDefined()
    expect(internals.store.tickets.get('orphan-part')).toBeUndefined()
    internals.stateRetentionTick()
    expect(internals.store.tickets.get('ended-part')).toBeUndefined()
    expect(internals.store.tickets.get('open-part')).toBeDefined()
  })
})

describe('#1505 a split cleanup that is held keeps its parts until the retry releases it', () => {
  const ASKED = '请分成两项、由总工拆单分给两个成员'
  const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
  const bot = 'market/0123456789abcdef'
  const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

  it('lets the router retry the split after the keep window, past a retention run (#1008)', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    let clock = Date.parse('2026-11-11T17:00:00.000Z')
    const host = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-split-cleanup-kept-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
      homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(clock).toISOString(), sessionName: (id: string) => id, stateKeepDays: 2,
      runCli: async (args: string[]) => (args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}') } as never)
    cleanupBeforeTempDirs(() => host.stop())
    expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
    host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(clock).toISOString(), text: TEXT,
      channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: 'direct-000000000001', context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: 'direct-000000000001' } } as never)
    host.pass()
    // The second part's accept fails (the third decide), and so does the cleanup's ignore of its trigger (the fourth): the
    // first part is stopped, and the cleanup is held.
    const decide = host.engine.decide.bind(host.engine)
    let calls = 0
    ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => {
      calls += 1
      if (calls === 3 || calls === 4) throw new Error('synthetic failure')
      return decide(id as never, outcome as never)
    }
    const input = { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts }
    const out = splitRequest(host, input)
    expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
    const internals = host as unknown as { splits: SplitBook; stateRetentionTick: () => void }
    const [part] = internals.splits.cleanupFor('1')!.children
    expect(host.store.tickets.get(part!)?.ended).toBeDefined()
    // Three days on, past the two-day horizon, retention runs before the router retries.
    clock += 3 * 24 * 3_600_000
    internals.stateRetentionTick()
    expect(host.store.tickets.get(part!)).toBeDefined()
    expect(splitRequest(host, input)).toMatchObject({ ok: false, code: 'part', ticket_id: out.ticket_id })
  })

  it('lets the parts of a held cleanup go on the run after its parent left the document (review of 1d8de89c, S1)', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    let clock = Date.parse('2026-11-11T17:00:00.000Z')
    const host = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-split-cleanup-gone-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
      homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(clock).toISOString(), sessionName: (id: string) => id, stateKeepDays: 2,
      runCli: async (args: string[]) => (args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}') } as never)
    cleanupBeforeTempDirs(() => host.stop())
    expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
    host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(clock).toISOString(), text: TEXT,
      channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: 'direct-000000000001', context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: 'direct-000000000001' } } as never)
    host.pass()
    const decide = host.engine.decide.bind(host.engine)
    let calls = 0
    ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => {
      calls += 1
      if (calls === 3 || calls === 4) throw new Error('synthetic failure')
      return decide(id as never, outcome as never)
    }
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
    const internals = host as unknown as { splits: SplitBook; stateRetentionTick: () => void }
    const [part] = internals.splits.cleanupFor('1')!.children
    // Someone stops the parent the cleanup holds: it never runs, and it ends.
    host.engine.stopTicket(out.ticket_id as string, 'stopped by the owner')
    expect(host.store.tickets.get(out.ticket_id as string)?.ended).toBeDefined()
    clock += 3 * 24 * 3_600_000
    internals.stateRetentionTick()
    expect(host.store.tickets.get(out.ticket_id as string)).toBeUndefined()
    expect(host.store.tickets.get(part!)).toBeDefined()
    internals.stateRetentionTick()
    expect(host.store.tickets.get(part!)).toBeUndefined()
  })
})

describe('#1505 retention keeps what integrating a split reads', () => {
  it('lets the router integrate two parts after a retention run, one part ended days before the other (review of 1d8de89c, S3)', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    let clock = Date.parse('2026-11-25T00:00:00.000Z'), tick = 0
    const local = ['router', 'member', 'member-two', 'observer']
    const h = new SuperagentHost({ home: mkdtempSync(join(tmpdir(), 'sa-split-integrate-')), canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
      presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
      canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn() {} }, deliverToSession: () => true, interval: () => () => {},
      now: () => new Date(clock + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }), stateKeepDays: 2 } as never)
    cleanupBeforeTempDirs(() => h.stop())
    expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
    h.start()
    const asked = h.request('请分成两项：甲写文档；乙写审校说明') as { triggerId: string }
    h.pass()
    const split = splitRequest(h, { trigger_id: asked.triggerId, title: '文档与审校', scope: '文档与审校', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '甲：文档', scope: '写文档', member: 'member' }, { title: '乙：审校', scope: '写审校说明', member: 'member-two' }] }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(split.ok).toBe(true)
    const parent = split.ticket_id, [first, second] = split.parts
    await vi.waitFor(() => {
      expect(h.executor.bindingFor('member', first!)).toBeDefined()
      expect(h.executor.bindingFor('member-two', second!)).toBeDefined()
    })
    expect(h.report('member', { state: 'ready', summary: 'member final', deliverable: { result: 'manual.md', to: 'requester' } }, first)).toMatchObject({ ok: true, deliveryPending: true })
    h.pass()
    // The second part comes three days on, past the two-day horizon; the parent then ends, and retention runs an hour later.
    clock += 3 * 24 * 3_600_000
    expect(h.report('member-two', { state: 'ready', summary: 'member-two final', deliverable: { result: 'review.md', to: 'reviewer' } }, second)).toMatchObject({ ok: true, deliveryPending: true })
    h.pass()
    h.store.atomic(() => { const ticket = h.store.tickets.get(parent)!; ticket.ended ??= { at: ticket.updatedAt, by: 'executor', outcome: 'completed' }; h.store.tickets.save(ticket) })
    h.pass()
    expect(h.deliverables.conflicts()).toEqual([{ deliverableId: parent, code: 'declaration-conflict' }])
    clock += 3_600_000
    ;(h as unknown as { stateRetentionTick: () => void }).stateRetentionTick()
    expect(h.store.tickets.get(first!)).toBeDefined()
    expect(h.integrateDeliveryResult('router', parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true, integrationPending: true, code: 'member-attribution-pending' })
  })
})
