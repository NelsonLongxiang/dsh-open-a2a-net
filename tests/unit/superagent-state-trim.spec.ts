// @vitest-environment node
/** #1088: `state({ only, openOnly, summaryMax })` trims the owner's team state on the server; no query returns it all. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { parseStateQuery, STATE_SECTIONS, STATE_SUMMARY_MAX } from '../../src/superagent/host/state-query.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import { watchState } from '../../src/superagent/idle-watch.ts'

const T0 = Date.parse('2026-12-05T10:00:00Z')
const LONG = '长'.repeat(500)

function team(home = mkdtempSync(join(tmpdir(), 'sa-state-trim-'))) {
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
    home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    now: () => new Date(T0).toISOString(),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const accept = (text: string): string => {
    const asked = h.request(text) as { triggerId: string }
    h.pass()
    return (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: text, scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  }
  const edit = (id: string, change: Record<string, unknown>): void => {
    const current = h.store.tickets.get(id)!
    h.store.atomic(() => h.store.tickets.save({ ...current, ...change } as never))
  }
  return { h, accept, edit }
}

/** Three tickets: one open with a long report summary and a short one, two ended; one old thread nobody waits on. */
function populated() {
  const t = team()
  const open = t.accept('开着的'), doneA = t.accept('已结甲'), doneB = t.accept('已结乙')
  const at = new Date(T0).toISOString()
  t.edit(open, { assignments: [
    { id: 'a-long', state: 'running', createdAt: at, report: { state: 'progress', summary: LONG, at } },
    { id: 'a-short', state: 'running', createdAt: at, report: { state: 'progress', summary: '短', at } },
  ] })
  for (const id of [doneA, doneB]) t.edit(id, { ended: { at, by: 'human', outcome: 'stopped' } })
  t.h.store.atomic(() => t.h.store.threads.save({ key: 'a2a:old', ref: { source: 'a2a', id: 'a2a:old' }, createdAt: at, lastAt: at, subscriptions: ['gone-ticket'], pending: [] } as never))
  const live = (t.h.state().threads as { key: string; ref: { source: string; id: string } }[]).find(x => x.ref.source === 'workbench')!
  t.h.store.atomic(() => t.h.store.messages.save({ message: { id: 'reply-1', channel: { source: 'workbench', thread: live.ref.id, address: { trigger: 'x' } }, text: '回复', kind: 'reply' }, status: 'sent', queuedAt: at } as never))
  return { ...t, open, doneA, doneB }
}

describe('#1088 state() trimming', () => {
  it('with no query returns every section, as before', () => {
    const { h } = populated()
    const state = h.state()
    expect(JSON.stringify(h.state({}))).toBe(JSON.stringify(state))
    for (const key of Object.keys(state)) expect(STATE_SECTIONS).toContain(key)
    for (const key of ['health', 'settings', 'executor', 'threads', 'tickets', 'memberTools']) expect(state).toHaveProperty(key)
    expect((state.tickets as unknown[]).length).toBe(3)
  })

  it('keeps the key order of the sections it returns', () => {
    const { h } = populated()
    const order = Object.keys(h.state())
    const names = STATE_SECTIONS.filter(name => order.includes(name))
    expect(order).toEqual([...names])
  })

  it('`only` returns just the named sections and does not build the others', () => {
    const { h } = populated()
    const spy = (name: 'tickets' | 'threads'): { calls: number } => {
      const calls = { calls: 0 }
      const list = h.store[name].list.bind(h.store[name])
      h.store[name].list = (() => { calls.calls++; return list() }) as never
      return calls
    }
    const threads = spy('threads')
    h.state()
    expect(threads.calls).toBeGreaterThan(0) // control: the full state does read the threads
    threads.calls = 0
    const picked = h.state({ only: ['health', 'executor', 'tickets'] })
    expect(Object.keys(picked)).toEqual(['health', 'executor', 'tickets'])
    expect(threads.calls).toBe(0)
    expect(Object.keys(h.state({ only: [] }))).toEqual([])
  })

  it('`openOnly` leaves out ended tickets and the threads nobody waits on or follows', () => {
    const { h, open, doneA } = populated()
    const trimmed = h.state({ openOnly: true })
    const ids = (trimmed.tickets as { id: string }[]).map(x => x.id)
    expect(ids).toEqual([open])
    expect(ids).not.toContain(doneA)
    const keys = (trimmed.threads as { key: string }[]).map(x => x.key)
    expect(keys).not.toContain('a2a:old')
    const all = (h.state().threads as { key: string }[]).map(x => x.key)
    expect(all).toContain('a2a:old')
    // Everything else is the same as the full state.
    expect(trimmed.health).toEqual(h.state().health)
  })

  it('`openOnly` keeps a thread that has pending work or is being evaluated', () => {
    const { h } = populated()
    const at = new Date(T0).toISOString()
    h.store.atomic(() => h.store.threads.save({ key: 'a2a:pending', ref: { source: 'a2a', id: 'a2a:pending' }, createdAt: at, lastAt: at, subscriptions: [], pending: ['trg-1'] } as never))
    const keys = (h.state({ openOnly: true }).threads as { key: string }[]).map(x => x.key)
    expect(keys).toContain('a2a:pending')
  })

  it('`openOnly` keeps a thread that is being evaluated, and one an open ticket subscribes to', () => {
    const { h, open } = populated()
    const at = new Date(T0).toISOString()
    h.store.atomic(() => {
      h.store.threads.save({ key: 'a2a:eval', ref: { source: 'a2a', id: 'a2a:eval' }, createdAt: at, lastAt: at, subscriptions: [], pending: [], evaluating: { id: 'ev-1', triggerIds: [], deadline: at } } as never)
      h.store.threads.save({ key: 'a2a:follows', ref: { source: 'a2a', id: 'a2a:follows' }, createdAt: at, lastAt: at, subscriptions: [open], pending: [] } as never)
      h.store.threads.save({ key: 'a2a:follows-ended', ref: { source: 'a2a', id: 'a2a:follows-ended' }, createdAt: at, lastAt: at, subscriptions: ['no-such-ticket'], pending: [] } as never)
    })
    const keys = (h.state({ openOnly: true }).threads as { key: string }[]).map(x => x.key)
    expect(keys).toContain('a2a:eval')
    expect(keys).toContain('a2a:follows')
    expect(keys).not.toContain('a2a:follows-ended')
  })

  it('`summaryMax` cuts long report summaries and marks them, and leaves short ones alone', () => {
    const { h, open } = populated()
    const ticket = (h.state({ summaryMax: 40 }).tickets as { id: string; assignments: { id: string; report: { summary: string; summaryTruncated?: true } }[] }[]).find(x => x.id === open)!
    const long = ticket.assignments.find(a => a.id === 'a-long')!.report, short = ticket.assignments.find(a => a.id === 'a-short')!.report
    expect(long.summary).toBe(LONG.slice(0, 40))
    expect(long.summaryTruncated).toBe(true)
    expect(short.summary).toBe('短')
    expect(short).not.toHaveProperty('summaryTruncated')
    // The stored ticket is not changed by a trimmed read.
    expect(h.store.tickets.get(open)!.assignments[0]!.report!.summary).toBe(LONG)
  })

  it('`summaryMax` does not leave half a surrogate pair at the cut', () => {
    const { h, open, edit } = populated()
    const at = new Date(T0).toISOString()
    edit(open, { assignments: [{ id: 'a-emoji', state: 'running', createdAt: at, report: { state: 'progress', summary: '😀'.repeat(40), at } }] })
    const cut = (h.state({ summaryMax: 21 }).tickets as { assignments: { report: { summary: string } }[] }[]).find(x => x.assignments.some(a => (a as { id?: string }).id === 'a-emoji'))!
      .assignments[0]!.report.summary
    expect(cut).toBe('😀'.repeat(10))
  })

  it('a trimmed state is far smaller than the full one', () => {
    const { h } = populated()
    const full = JSON.stringify(h.state()).length
    const light = JSON.stringify(h.state({ only: ['tickets', 'health', 'executor'], openOnly: true, summaryMax: 40 })).length
    expect(light).toBeLessThan(full / 2)
  })

  it('`summary: true` projects compact tickets without mandate/inputs/history, honors summaryMax, and leaves stored tickets untouched', () => {
    const { h, open, edit } = populated()
    const at = new Date(T0).toISOString()
    edit(open, {
      mandate: { goal: 'G'.repeat(800), scope: 'S'.repeat(400) },
      inputs: Array.from({ length: 5 }, (_, i) => ({ id: `in-${i}`, kind: 'trigger', triggerId: `t-${i}`, at, note: 'N'.repeat(300) })),
      assignments: [
        { id: 'a-old', state: 'ended', createdAt: at, endedAt: at, report: { state: 'progress', summary: LONG, at } },
        { id: 'a-latest', state: 'running', createdAt: at, report: { state: 'progress', summary: LONG, at } },
      ],
    })
    const fullTicketsBytes = JSON.stringify(h.state({ only: ['tickets'], openOnly: true })).length
    const compactState = h.state({ only: ['tickets'], openOnly: true, summary: true, summaryMax: 40 })
    const compactTicketsBytes = JSON.stringify(compactState).length
    expect(compactTicketsBytes).toBeLessThan(fullTicketsBytes / 3)

    const tickets = compactState.tickets as Array<Record<string, any>>
    expect(tickets).toHaveLength(1)
    const row = tickets[0]!
    expect(row).toMatchObject({
      id: open,
      title: '开着的',
      assignmentCount: 2,
      inputCount: 5,
      summaryView: true,
    })
    expect(row).not.toHaveProperty('mandate')
    expect(row).not.toHaveProperty('inputs')
    expect(row).not.toHaveProperty('assignments')
    expect(row.latestAssignment).toMatchObject({
      id: 'a-latest',
      state: 'running',
      report: { state: 'progress', summary: LONG.slice(0, 40), summaryTruncated: true },
    })
    // Stored ticket is untouched
    expect(h.store.tickets.get(open)!.inputs).toHaveLength(5)
    expect(h.store.tickets.get(open)!.assignments).toHaveLength(2)
    expect(h.store.tickets.get(open)!.assignments[1]!.report!.summary).toBe(LONG)
  })

  // #1122 评审遗留的存活变异：把 compactTicket 里的 attention 去掉后没有用例失败。
  // 纯文本 `a2a-net user state` 的 `[question]` 标记读的就是这个字段（cli/a2a.mjs），紧凑视图必须保留它。
  it('`summary: true` keeps the attention question a plain `user state` marks `[question]`', () => {
    const { h, open, edit } = populated()
    edit(open, { attention: { id: 'att-1', question: '要不要这样做？' } })
    const row = (h.state({ only: ['tickets'], openOnly: true, summary: true }).tickets as Array<Record<string, any>>)[0]!
    expect(row.summaryView).toBe(true)
    expect(row.attention).toEqual({ id: 'att-1', question: '要不要这样做？' })
    expect((h.store.tickets.get(open) as { attention?: unknown }).attention).toEqual({ id: 'att-1', question: '要不要这样做？' })
  })

  it('threads projection calls decisions.byThread once per thread (no double scan)', () => {
    const { h } = populated()
    const calls = new Map<string, number>()
    const orig = h.store.decisions.byThread.bind(h.store.decisions)
    h.store.decisions.byThread = ((key: string) => { calls.set(key, (calls.get(key) ?? 0) + 1); return orig(key) }) as never
    const res = h.state({ only: ['threads'] })
    expect((res.threads as unknown[]).length).toBeGreaterThan(0)
    for (const count of calls.values()) expect(count).toBe(1)
  })
})

describe('#1088 an unreadable team history is never trimmed away', () => {
  const unreadable = () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-state-trim-bad-'))
    mkdirSync(join(home, 'superagent'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'state.json'), '{"v":9}')
    return team(home).h
  }
  it('returns `error` whatever `only` names, in its place among the sections', () => {
    const h = unreadable()
    const full = h.state()
    expect(String(full.error)).toContain('unreadable')
    expect(h.state({ only: ['tickets', 'memberTools'] }).error).toBe(full.error)
    expect(Object.keys(h.state({ only: ['tickets'] }))).toEqual(['error', 'tickets'])
    // Whole state: `error` keeps the place it had before (after `serves`, before `threads`).
    const order = Object.keys(full)
    expect(order.indexOf('error')).toBeLessThan(order.indexOf('threads'))
  })
  it('the sections `user watch` asks for still make it refuse the snapshot', () => {
    const h = unreadable()
    const asked = h.state({ only: ['settings', 'executor', 'tickets', 'health', 'memberTools'] })
    expect(() => watchState(asked)).toThrow(/incomplete team snapshot/)
  })
  it('a readable history has no `error` key, with or without `only`', () => {
    const { h } = populated()
    expect(h.state()).not.toHaveProperty('error')
    expect(h.state({ only: ['tickets'] })).not.toHaveProperty('error')
  })
})

describe('#1088 GET parameters', () => {
  const parse = (query: string) => parseStateQuery(new URLSearchParams(query))
  it('no parameters is the whole state; each one is read as written', () => {
    expect(parse('teamId=x')).toEqual({})
    expect(parse('only=tickets,health&only=executor&open=1&summaryMax=100&summary=1')).toEqual({ only: ['tickets', 'health', 'executor'], openOnly: true, summaryMax: 100, summary: true })
    expect(parse('open=0&summary=0')).toEqual({})
    expect(parse('open=true&summary=true')).toEqual({ openOnly: true, summary: true })
    expect(parse('summary=false')).toEqual({})
  })
  it('refuses an unknown section by name, an empty list, a bad open, a bad summary and an out-of-range summaryMax', () => {
    expect(parse('only=tickets,tickts')).toEqual({ error: 'only: unknown section tickts' })
    expect(parse('only=')).toEqual({ error: 'only: name at least one section' })
    expect(parse('open=maybe')).toEqual({ error: 'open: use 1 or 0' })
    expect(parse('summary=maybe')).toEqual({ error: 'summary: use 1 or 0' })
    for (const bad of ['0', '19', '20001', '-5', '1.5', 'abc', '']) expect(parse(`summaryMax=${bad}`)).toHaveProperty('error')
    for (const good of [STATE_SUMMARY_MAX.min, STATE_SUMMARY_MAX.max]) expect(parse(`summaryMax=${good}`)).toEqual({ summaryMax: good })
  })
})
