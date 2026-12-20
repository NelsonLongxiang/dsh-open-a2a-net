// @vitest-environment node
import { mkdtempSync } from '../temp-dirs.ts'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { JsonRepositories, type StoredMessage } from '../../src/superagent/host/store.ts'
import { planStateRetention, retentionCounts, RETENTION_MIN_MS, type RetentionInput } from '../../src/superagent/host/state-retention.ts'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-07T00:00:00Z')
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString()
const KEEP = { now: NOW, keepMs: 2 * DAY }

const ticket = (id: string, ended?: number, extra: Record<string, unknown> = {}) => ({ id, title: id, decisionId: 'd-' + id, mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: ago(10), ...(ended !== undefined ? { ended: { at: ago(ended), by: 'host', outcome: 'done' } } : {}), ...extra }) as never
const trigger = (id: string, days: number) => ({ id, source: 'a2a', threads: [], actor: {}, human: false, at: ago(days), text: 'x', meta: {} }) as never
const decision = (id: string, days: number, threadKey: string, triggerIds: string[], ticketId?: string) => ({ id, evalId: 'e', threadKey, triggerIds, policyVersion: '1', at: ago(days), kind: 'ticket', reason: [], strength: 'strong', ...(ticketId !== undefined ? { ticketId } : {}) }) as never
const message = (id: string, status: StoredMessage['status'], days: number, ticketId?: string): StoredMessage => ({ message: { id, channel: { source: 'workbench' } as never, text: 't', kind: 'reply', ...(ticketId !== undefined ? { ticketId } : {}) }, status, queuedAt: ago(days), ...(status === 'sent' ? { sentAt: ago(days) } : {}), ...(status === 'dropped' ? { droppedAt: ago(days) } : {}) })
const thread = (key: string, pending: string[] = []) => ({ key, ref: {}, createdAt: ago(10), subscriptions: [], correlated: [], pending }) as never
const disp = (fanout: string[], extra: Record<string, unknown> = {}) => ({ fanout, at: ago(5), ...extra }) as never

const base = (over: Partial<RetentionInput> = {}): RetentionInput => ({ tickets: [], triggers: [], dispositions: [], decisions: [], outbox: [], threads: [], ...over })

describe('#990 which tickets go', () => {
  it('an ended ticket older than the horizon goes; an open one, a recent one and one ended exactly at the horizon stay', () => {
    const plan = planStateRetention(base({ tickets: [ticket('old', 5), ticket('open'), ticket('recent', 1), ticket('edge', 2)] }), KEEP)
    expect(plan.tickets).toEqual(['old'])
    expect(plan.horizon).toBe(ago(2))
  })
  it('an old ended ticket a kept ticket names stays, and so does what it names in turn', () => {
    const plan = planStateRetention(base({ tickets: [ticket('grand', 9), ticket('parent', 9, { answers: ['grand'] }), ticket('child', undefined, { follows: [{ parent: 'parent' }] }), ticket('lone', 9)] }), KEEP)
    expect(plan.tickets).toEqual(['lone'])
  })
  it('a ticket the caller holds stays whatever its age, and so does what it names (#1505)', () => {
    const tickets = [ticket('part', 9, { answers: ['named'] }), ticket('named', 9), ticket('loose', 9)]
    expect(planStateRetention(base({ tickets }), KEEP).tickets).toEqual(['part', 'named', 'loose'])
    expect(planStateRetention(base({ tickets }), { ...KEEP, held: new Set(['part']) }).tickets).toEqual(['loose'])
  })
  it('an ended ticket whose end time does not parse stays', () => {
    const bad = { ...(ticket('bad', 9) as object), ended: { at: 'not a time', by: 'host', outcome: 'done' } } as never
    expect(planStateRetention(base({ tickets: [bad] }), KEEP).tickets).toEqual([])
  })
  it('refuses a horizon shorter than a day', () => {
    expect(() => planStateRetention(base(), { now: NOW, keepMs: RETENTION_MIN_MS - 1 })).toThrow(RangeError)
    expect(() => planStateRetention(base(), { now: NOW, keepMs: Number.NaN })).toThrow(RangeError)
  })
})

describe('#990 outbox, decisions and triggers follow their tickets', () => {
  it('outbox: a pending row always stays; a gone ticket\'s rows go; a kept ticket\'s rows stay; a row of no ticket goes once old', () => {
    const plan = planStateRetention(base({ tickets: [ticket('gone', 9), ticket('kept')], outbox: [
      message('p', 'pending', 9, 'gone'), message('g', 'sent', 9, 'gone'), message('k', 'sent', 9, 'kept'), message('n-old', 'dropped', 9), message('n-new', 'sent', 1),
    ] }), KEEP)
    // B5: the pending row \`p\` names \`gone\`, so that ticket stays, and with it its sent row \`g\`.
    expect(plan.tickets).toEqual([])
    expect(plan.outbox).toEqual(['n-old'])
  })
  it('decisions: a gone ticket\'s go; one of no ticket goes once old unless its thread is busy or one of its triggers waits', () => {
    const plan = planStateRetention(base({
      tickets: [ticket('gone', 9), ticket('kept')],
      threads: [thread('busy', ['t-wait']), thread('quiet')],
      decisions: [decision('dg', 9, 'quiet', [], 'gone'), decision('dk', 9, 'quiet', [], 'kept'), decision('dold', 9, 'quiet', ['t1']), decision('dnew', 1, 'quiet', []), decision('dbusy', 9, 'busy', []), decision('dwait', 9, 'quiet', ['t-wait'])],
    }), KEEP)
    expect(plan.decisions).toEqual(['dg', 'dold'])
  })
  it('triggers: only an old one nothing live needs goes', () => {
    const plan = planStateRetention(base({
      tickets: [ticket('gone', 9), ticket('kept', undefined, { inputs: [{ triggerId: 't-input' }] })],
      threads: [thread('th', ['t-wait'])],
      decisions: [decision('d-kept', 1, 'th2', ['t-named']), decision('d-gone', 9, 'th2', ['t-dg'], 'gone')],
      triggers: [trigger('t-free', 9), trigger('t-new', 1), trigger('t-wait', 9), trigger('t-named', 9), trigger('t-input', 9), trigger('t-reach-kept', 9), trigger('t-reach-gone', 9), trigger('t-dg', 9), trigger('t-acked', 9), trigger('t-keptdec', 9)],
      dispositions: [['t-reach-kept', disp(['kept'])], ['t-reach-gone', disp(['gone'])], ['t-dg', disp([], { decisionId: 'd-gone' })], ['t-acked', disp([], { acked: ['kept'] })], ['t-keptdec', disp([], { decisionId: 'd-kept' })]],
    }), KEEP)
    expect(plan.triggers.sort()).toEqual(['t-dg', 't-free', 't-reach-gone'])
  })
})

describe('#1136 review fixes (FAIL 7471749832)', () => {
  const evalThread = (key: string, triggerIds: string[], primary = triggerIds[0]) => ({ ...(thread(key) as object), evaluating: { triggerIds, primary, at: ago(5) } }) as never
  it('B1: a trigger in a running eval and the decisions on that thread stay', () => {
    const plan = planStateRetention(base({ threads: [evalThread('th-eval', ['tr-in-eval'])], triggers: [trigger('tr-in-eval', 9)], decisions: [decision('d-on-eval', 9, 'th-eval', [])] }), KEEP)
    expect(plan.triggers).toEqual([])
    expect(plan.decisions).toEqual([])
    // A batch eval holds several triggers; the ones after the primary are live too.
    const batch = planStateRetention(base({ threads: [evalThread('th-batch', ['tr-a', 'tr-b'], 'tr-a')], triggers: [trigger('tr-a', 9), trigger('tr-b', 9)] }), KEEP)
    expect(batch.triggers).toEqual([])
    const primaryOnly = planStateRetention(base({ threads: [evalThread('th2', [], 'tr-primary')], triggers: [trigger('tr-primary', 9)] }), KEEP)
    expect(primaryOnly.triggers).toEqual([])
  })
  it('B2: an ended ticket with undelivered input, a pending or running assignment, or an open question stays', () => {
    const plan = planStateRetention(base({ tickets: [
      ticket('t-wake', 9, { undelivered: ['in-1'] }),
      ticket('t-running', 9, { assignments: [{ state: 'running' }] }),
      ticket('t-pending', 9, { assignments: [{ state: 'pending' }] }),
      ticket('t-asking', 9, { attention: { question: 'q' } }),
      ticket('t-done', 9, { assignments: [{ state: 'ended' }] }),
    ] }), KEEP)
    expect(plan.tickets).toEqual(['t-done'])
  })
  it('B3: rows whose ticket or decision an earlier run removed are still collected once old (bounded across runs)', () => {
    const plan = planStateRetention(base({
      outbox: [message('m-orphan-old', 'sent', 30, 'long-gone'), message('m-orphan-new', 'sent', 1, 'long-gone'), message('m-orphan-pending', 'pending', 30, 'long-gone')],
      triggers: [trigger('tr-orphan', 30)],
      dispositions: [['tr-orphan', disp(['long-gone'], { decisionId: 'd-long-gone' })]],
      decisions: [decision('d-orphan', 30, 'q', [], 'long-gone')],
      threads: [thread('q')],
    }), KEEP)
    expect(plan.outbox).toEqual(['m-orphan-old'])
    expect(plan.triggers).toEqual(['tr-orphan'])
    expect(plan.decisions).toEqual(['d-orphan'])
  })
  it('B3: two runs in a row: what the first kept because it was pending goes in the second once it is sent and old', () => {
    const now2 = NOW + 30 * DAY
    const after = planStateRetention(base({ outbox: [{ ...message('m-was-pending', 'sent', 0, 'gone'), sentAt: new Date(NOW).toISOString() }] }), { now: now2, keepMs: 2 * DAY })
    expect(after.outbox).toEqual(['m-was-pending'])
  })
  it('B4: a decision of a removed ticket stays while its thread is busy, its trigger waits, or it is recent', () => {
    const plan = planStateRetention(base({
      tickets: [ticket('gone', 9)],
      threads: [thread('busy', ['tr-w']), thread('quiet')],
      decisions: [decision('d-busy', 9, 'busy', [], 'gone'), decision('d-waits', 9, 'quiet', ['tr-w'], 'gone'), decision('d-recent', 0.1, 'quiet', [], 'gone'), decision('d-old', 9, 'quiet', [], 'gone')],
    }), KEEP)
    expect(plan.tickets).toEqual(['gone'])
    expect(plan.decisions).toEqual(['d-old'])
  })
  it('B5: a pending workbench reply keeps the ticket and trigger it is delivered through, and the ticket\'s origin trigger', () => {
    const reply: StoredMessage = { message: { id: 'reply-1', channel: { source: 'workbench', address: { trigger: 'tr-addr' } } as never, text: 't', kind: 'reply', ticketId: 'gone' }, status: 'pending', queuedAt: ago(9) }
    const plan = planStateRetention(base({
      tickets: [ticket('gone', 9, { origin: { triggerId: 'tr-origin' } })],
      triggers: [trigger('tr-origin', 9), trigger('tr-addr', 9), trigger('tr-free', 9)],
      outbox: [reply],
    }), KEEP)
    expect(plan.tickets).toEqual([])
    expect(plan.triggers).toEqual(['tr-free'])
    expect(plan.outbox).toEqual([])
  })
  it('B5: once the reply is sent and old, the next plan collects all three', () => {
    const sent: StoredMessage = { message: { id: 'reply-1', channel: { source: 'workbench', address: { trigger: 'tr-addr' } } as never, text: 't', kind: 'reply', ticketId: 'gone' }, status: 'sent', queuedAt: ago(9), sentAt: ago(8) }
    const plan = planStateRetention(base({
      tickets: [ticket('gone', 9, { origin: { triggerId: 'tr-origin' } })],
      triggers: [trigger('tr-origin', 9), trigger('tr-addr', 9)],
      outbox: [sent],
    }), KEEP)
    expect(plan.tickets).toEqual(['gone'])
    expect(plan.triggers.sort()).toEqual(['tr-addr', 'tr-origin'])
    expect(plan.outbox).toEqual(['reply-1'])
  })
  it('N1: a disposition that reached a kept ticket through handbacks or context keeps its trigger', () => {
    const plan = planStateRetention(base({
      tickets: [ticket('kept')],
      triggers: [trigger('t-hb', 9), trigger('t-ctx', 9)],
      dispositions: [['t-hb', disp([], { handbacks: [{ ticketId: 'kept', reason: 'r', at: ago(9) }] })], ['t-ctx', disp([], { context: ['kept'] })]],
    }), KEEP)
    expect(plan.triggers).toEqual([])
  })
  it('N2: a ticket id is matched as a whole quoted value, not as a substring of a longer id', () => {
    const plan = planStateRetention(base({ tickets: [ticket('t1', 9), ticket('t10')] }), KEEP)
    expect(plan.tickets).toEqual(['t1'])
  })
  it('N2: an empty plan does not rewrite the file', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'state-retention-empty-')), 'state.json')
    const store = new JsonRepositories(path)
    store.atomic(() => store.tickets.save(ticket('kept')))
    const before = statSync(path).mtimeMs
    writeFileSync(path, readFileSync(path, 'utf8'))
    const marker = statSync(path).mtimeMs
    store.prune({ horizon: ago(2), tickets: [], triggers: [], decisions: [], outbox: [] })
    expect(statSync(path).mtimeMs).toBe(marker)
    expect(before).toBeGreaterThan(0)
  })
})

describe('#990 JsonRepositories.prune', () => {
  const fill = (store: JsonRepositories) => store.atomic(() => {
    store.tickets.save(ticket('gone', 9)); store.tickets.save(ticket('kept'))
    store.triggers.save(trigger('t-old', 9)); store.triggers.saveDisposition('t-old', disp(['gone']))
    store.triggers.save(trigger('t-new', 1))
    store.decisions.save(decision('d1', 9, 'k', ['t-old'], 'gone'))
    store.messages.save(message('m1', 'sent', 9, 'gone')); store.messages.save(message('m2', 'pending', 9, 'kept'))
    store.threads.save(thread('k'))
  })
  it('removes exactly the plan in one write, and the file shrinks and reloads', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'state-retention-')), 'state.json')
    const store = new JsonRepositories(path)
    fill(store)
    store.atomic(() => {
      for (let i = 0; i < 200; i += 1) store.messages.save(message('bulk-' + String(i), 'sent', 9, 'gone'))
    })
    const before = statSync(path).size
    const plan = planStateRetention(store.retentionInput(), KEEP)
    expect(retentionCounts(plan)).toEqual({ tickets: 1, triggers: 1, decisions: 1, outbox: 201, threads: 1 })
    store.prune(plan)
    expect(statSync(path).size).toBeLessThan(before)
    const again = new JsonRepositories(path)
    expect(again.loadError).toBeUndefined()
    expect(again.tickets.list().map(t => t.id)).toEqual(['kept'])
    expect(again.triggers.get('t-old')).toBeUndefined()
    expect(again.triggers.disposition('t-old')).toBeUndefined()
    expect(again.triggers.get('t-new')).toBeDefined()
    expect(again.decisions.list()).toEqual([])
    expect(again.messages.list().map(r => r.message.id)).toEqual(['m2'])
    expect(again.threads.list().map(t => t.key)).toEqual([])
    expect(JSON.parse(readFileSync(path, 'utf8')).v).toBe(1)
  })
  it('a second plan on the pruned store removes nothing', () => {
    const store = new JsonRepositories('')
    fill(store)
    store.prune(planStateRetention(store.retentionInput(), KEEP))
    expect(retentionCounts(planStateRetention(store.retentionInput(), KEEP))).toEqual({ tickets: 0, triggers: 0, decisions: 0, outbox: 0, threads: 0 })
  })
  it('a store that could not load refuses to prune', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-retention-bad-'))
    const path = join(dir, 'state.json')
    writeFileSync(path, '{not json')
    const store = new JsonRepositories(path)
    expect(store.loadError).toBeDefined()
    expect(() => store.prune({ horizon: ago(2), tickets: ['x'], triggers: [], decisions: [], outbox: [] })).toThrow()
    expect(readFileSync(path, 'utf8')).toBe('{not json')
  })
})
