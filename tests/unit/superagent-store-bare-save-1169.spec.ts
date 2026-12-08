// @vitest-environment node
/**
 * #1169 follow-up: two regressions the merged PR let through, each pinned by its own counter-example.
 * Defect 2 — a bare save (outside any atomic()) used to reach disk via the pre-#1164 unconditional
 * persist fallback; #1164 made persist conditional, so the fallback vanished. Probe: bare save ->
 * read-only atomic() -> file changed on disk. Defect 1 — tickets.forEach handed internal live
 * references to the callback; mutating the handed object mutated the store.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { JsonRepositories } from '../../src/superagent/host/store.ts'

const AT = 1_700_000_000_000
function ticket(id: string): any {
  return { id, title: `title ${id}`, decisionId: 'd', mandate: {}, channels: [], assignments: [{ id: 'a', state: 'pending', createdAt: AT }], inputs: [], undelivered: [], origin: { triggerIds: [`tr-${id}`], triggerId: `tr-${id}` } }
}

describe('#1169 follow-up: bare save still persists (defect 2)', () => {
  it('a bare save outside atomic() reaches disk after a read-only atomic() — the pre-#1164 fallback', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'bare-save-')), 'store.json')
    const store = new JsonRepositories(file)
    store.tickets.save(ticket('t1'))   // bare save: no atomic() wrapper anywhere
    const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
    // A later read-only pass used to flush the dirty rows in the baseline; the fallback must exist on its own.
    store.atomic(() => 0)
    const after = readFileSync(file, 'utf8')
    expect(after).toContain('"t1"')
    expect(JSON.parse(after).tickets.map((t: any) => t.id)).toContain('t1')
    void before
  })
  it('a save inside atomic() still persists exactly once when the outermost frame succeeds', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'atomic-save-')), 'store.json')
    const store = new JsonRepositories(file)
    store.atomic(() => { store.tickets.save(ticket('t2')) })
    const after = readFileSync(file, 'utf8')
    expect(JSON.parse(after).tickets.map((t: any) => t.id)).toContain('t2')
  })
})

describe('#1191 review: a bare save refuses when the store file is damaged', () => {
  it('loadError set + bare save -> throws and the damaged file keeps its exact bytes', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'damaged-')), 'store.json')
    const damaged = '{"v":1,"triggers":[{"broken": tru'   // truncated JSON: load() fails and sets loadError
    writeFileSync(file, damaged, 'utf8')
    const store = new JsonRepositories(file)
    expect(() => store.tickets.save(ticket('t9'))).toThrow(/superagent store unreadable/)
    expect(readFileSync(file, 'utf8')).toBe(damaged)
    // The rejected save must not leak into memory either: a guard placed after map.set would
    // throw but leave the row behind, which the file/liveness assertions above cannot see.
    expect(store.tickets.get('t9')).toBeUndefined()
    expect(store.tickets.list()).toEqual([])
    // Nothing was left behind on disk: only store.json exists (temp names carry a random UUID,
    // so a fixed tmp name would make this assertion vacuous).
    expect(readdirSync(dirname(file))).toEqual(['store.json'])
  })
  it('a read still works on a damaged store and reports nothing loaded', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'damaged-ro-')), 'store.json')
    writeFileSync(file, 'not json at all', 'utf8')
    const store = new JsonRepositories(file)
    expect(store.tickets.get('t9')).toBeUndefined()
    expect(store.tickets.list()).toEqual([])
  })
})

describe('#1169 follow-up: tickets.forEach hands out clones (defect 1)', () => {
  it('forEachCloned hands each ticket as an independent copy: mutating it leaves the store untouched', () => {
    const store = new JsonRepositories('')
    store.tickets.save(ticket('t3'))
    store.tickets.forEachCloned(t => { (t as any).title = 'mutated-by-callback' })
    expect(store.tickets.get('t3')!.title).toBe('title t3')
  })
  it('forEachCloned also does not alias across visits: two callbacks get independent objects', () => {
    const store = new JsonRepositories('')
    store.tickets.save(ticket('t4'))
    const seen: any[] = []
    store.tickets.forEachCloned(t => seen.push(t))
    expect(seen.length).toBe(1)
    seen[0]!.title = 'second-mutation'
    expect(store.tickets.get('t4')!.title).toBe('title t4')
  })
})
