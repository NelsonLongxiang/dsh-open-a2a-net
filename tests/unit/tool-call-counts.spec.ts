import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ToolCallCounts } from '../../src/tool-call-counts.ts'
import { mkdtempSync } from '../temp-dirs.ts'

function pathForCounts(): string {
  return join(mkdtempSync(join(tmpdir(), 'a2a-counts-')), 'state', 'tool-call-counts.json')
}

const stamp = (iso: string): number => Date.parse(iso)

describe('tool call counts', () => {
  it('counts original tool names separately, ignores other names and persists across restart', () => {
    const path = pathForCounts()
    const now = () => stamp('2026-12-13T23:59:59Z')
    const store = new ToolCallCounts(path, now)
    for (const name of ['a2a', 'a2a', 'a2a_status', 'superagent_read', 'a2a_host_quiet', 'a2a_goal_rest', 'run_code', 'a2a_other', '__proto__']) store.note(name)
    const expected = { day: '2026-12-13', complete: false, counts: { a2a: 2, a2a_status: 1, superagent_read: 1, a2a_host_quiet: 1, a2a_goal_rest: 1 } }
    expect(store.view()).toEqual({ retainedDays: 14, persisted: true, days: [expected] })
    expect(new ToolCallCounts(path, now).view().days).toEqual([expected])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ days: [expected] })
  })

  it('rotates at UTC midnight, records zero days, and prunes the fifteenth date on disk', () => {
    let at = stamp('2026-11-30T23:59:59Z')
    const path = pathForCounts()
    const store = new ToolCallCounts(path, () => at)
    store.note('a2a_status')
    at++
    at += 999
    store.note('a2a')
    expect(store.view().days).toEqual([
      { day: '2026-12-01', counts: { a2a: 1 }, complete: false },
      { day: '2026-11-30', counts: { a2a_status: 1 }, complete: false },
    ])
    at = stamp('2026-12-14T00:00:00Z')
    store.touch()
    const { days } = store.view()
    expect(days).toHaveLength(14)
    expect(days[0]).toEqual({ day: '2026-12-14', counts: {}, complete: false })
    expect(days[1]).toEqual({ day: '2026-12-13', counts: {}, complete: true })
    expect(days.at(-1)).toEqual({ day: '2026-12-01', counts: { a2a: 1 }, complete: true })
    expect(JSON.parse(readFileSync(path, 'utf8')).days).toEqual(days)
  })

  it('keeps restart days partial and never backfills a gap as observed', () => {
    const path = pathForCounts()
    const first = new ToolCallCounts(path, () => stamp('2026-12-01T09:00:00Z'))
    first.note('a2a_tasks')
    let at = stamp('2026-12-03T22:00:00Z')
    const second = new ToolCallCounts(path, () => at)
    second.note('a2a')
    at = stamp('2026-12-05T00:00:00Z')
    second.touch()
    expect(second.view().days).toEqual([
      { day: '2026-12-05', counts: {}, complete: false },
      { day: '2026-12-04', counts: {}, complete: true },
      { day: '2026-12-03', counts: { a2a: 1 }, complete: false },
      { day: '2026-12-01', counts: { a2a_tasks: 1 }, complete: false },
    ])
  })

  it('keeps calls in memory and retries write failures without leaking the error into dispatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-counts-blocked-'))
    const blocker = join(dir, 'store')
    writeFileSync(blocker, '')
    const warn = vi.fn()
    const store = new ToolCallCounts(join(blocker, 'calls.json'), () => stamp('2026-12-14T12:00:00Z'), warn)
    expect(() => store.note('a2a')).not.toThrow()
    expect(store.view()).toMatchObject({ persisted: false, days: [{ counts: { a2a: 1 } }] })
    expect(warn).toHaveBeenCalled()
    expect(existsSync(join(blocker, 'calls.json'))).toBe(false)
    renameSync(blocker, join(dir, 'moved-blocker'))
    store.touch()
    expect(store.view()).toMatchObject({ persisted: true, days: [{ counts: { a2a: 1 } }] })
    expect(JSON.parse(readFileSync(join(blocker, 'calls.json'), 'utf8')).days[0].counts).toEqual({ a2a: 1 })
  })
})
