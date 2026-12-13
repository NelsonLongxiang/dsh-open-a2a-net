// @vitest-environment node
/**
 * #1308 step 4: streaming startup loader for `JsonRepositories` (`store-stream.ts`).
 *
 * Verifies exact parity with whole-file `JSON.parse` across tiny chunk boundaries (splitting multi-byte UTF-8,
 * surrogate pairs, escape sequences and nested structures), fail-closed handling on every malformed shape,
 * duplicate-key last-writer-wins semantics, and multi-MiB startup loading.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonRepositories, type StoredMessage } from '../../src/superagent/host/store.ts'
import { streamParseStoreFile, type StoreSection } from '../../src/superagent/host/store-stream.ts'
import type { Decision, Thread, Ticket, Trigger, TriggerDisposition } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

const dir = (): string => mkdtempSync(join(tmpdir(), 'sa-store-stream-'))

function sampleDoc() {
  const trigger: Trigger = {
    id: 'tr-1',
    source: 'a2a',
    threads: [{ source: 'a2a', id: 'th-1' }],
    actor: { source: 'a2a', id: 'dsh/12345678' },
    human: false,
    addressed: 'direct',
    at: '2026-12-09T00:00:00.000Z',
    text: '中文引号"含转义\\斜杠"与括号{}[],:以及表情🚀🧪尾斜杠\\',
    meta: { nested: { arr: [1, true, false, null, 'ok\\'] }, unicode: '测试' },
  }
  const disposition: [string, TriggerDisposition] = ['tr-1', { kind: 'ticket', ticketId: 't-1', at: '2026-12-09T00:00:01.000Z' } as unknown as TriggerDisposition]
  const thread: Thread = { key: 'a2a:th-1', source: 'a2a', id: 'th-1', subscriptions: ['t-1'], pending: [] } as unknown as Thread
  const ticket: Ticket = {
    id: 't-1',
    title: '工单 [标题] {含特殊字符}',
    mandate: { scope: '核对\\路径"a/b"与emoji🔥', reason: 'r', triggerId: 'tr-1' },
    threadKeys: ['a2a:th-1'],
    createdAt: '2026-12-09T00:00:01.000Z',
    updatedAt: '2026-12-09T00:00:02.000Z',
    inputs: [{ id: 'in-1', kind: 'note', at: '2026-12-09T00:00:02.000Z', text: 'line1\nline2\t"quoted"' }],
    undelivered: [],
    assignments: [],
  } as unknown as Ticket
  const decision: Decision = {
    id: 'dec-1',
    threadKey: 'a2a:th-1',
    evalId: 'ev-1',
    kind: 'accept',
    at: '2026-12-09T00:00:01.000Z',
    reason: '通过\\确认',
    triggerIds: ['tr-1'],
  } as unknown as Decision
  const outbox: StoredMessage = {
    message: { id: 'msg-1', ticketId: 't-1', kind: 'reply', text: '回执🚀完成', channel: { source: 'a2a', thread: 'th-1', address: { task: 'task-1' } } } as unknown as StoredMessage['message'],
    status: 'sent',
    queuedAt: '2026-12-09T00:00:03.000Z',
    sentAt: '2026-12-09T00:00:04.000Z',
  }
  return { v: 1, triggers: [trigger], dispositions: [disposition], threads: [thread], tickets: [ticket], decisions: [decision], outbox: [outbox] }
}

describe('#1308 step 4: streamParseStoreFile and JsonRepositories streaming load', () => {
  it.each([7, 13, 64, 65536])('matches JSON.parse byte-for-byte with chunkBytes=%i across UTF-8, emoji, escapes, pretty-print and reordered keys', chunkBytes => {
    const doc = sampleDoc()
    // Put sections in non-canonical order with an extra unknown top-level key and pretty-printed whitespace.
    const reordered = {
      tickets: doc.tickets,
      extraMeta: { note: 'ignored', flags: [true, false, null, 42] },
      outbox: doc.outbox,
      decisions: doc.decisions,
      threads: doc.threads,
      dispositions: doc.dispositions,
      triggers: doc.triggers,
      v: 1,
    }
    const file = join(dir(), 'state.json')
    writeFileSync(file, JSON.stringify(reordered, null, 2) + '\n')

    const seen: Record<StoreSection, unknown[]> = { triggers: [], dispositions: [], threads: [], tickets: [], decisions: [], outbox: [] }
    streamParseStoreFile(file, {
      onSection: section => { seen[section] = [] },
      onElement: (section, value) => { seen[section].push(value) },
    }, chunkBytes)

    expect(seen.triggers).toEqual(doc.triggers)
    expect(seen.dispositions).toEqual(doc.dispositions)
    expect(seen.threads).toEqual(doc.threads)
    expect(seen.tickets).toEqual(doc.tickets)
    expect(seen.decisions).toEqual(doc.decisions)
    expect(seen.outbox).toEqual(doc.outbox)
  })

  it('matches JSON.parse last-writer-wins when a section key or v appears twice', () => {
    const doc = sampleDoc()
    const file = join(dir(), 'dup.json')
    const raw = `{"v":2,"triggers":[${JSON.stringify(doc.triggers[0])}],"triggers":[],"dispositions":[],"threads":[],"tickets":[${JSON.stringify(doc.tickets[0])}],"decisions":[],"outbox":[],"v":1}`
    writeFileSync(file, raw)
    const store = new JsonRepositories(file)
    expect(store.loadError).toBeUndefined()
    expect(store.triggers.get('tr-1')).toBeUndefined()
    expect(store.tickets.get('t-1')?.title).toBe(doc.tickets[0]!.title)
  })

  it.each([
    ['non-array earlier section followed by valid array', (ticket: unknown) => `{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":null,"tickets":[${JSON.stringify(ticket)}],"decisions":[],"outbox":[]}`],
    ['earlier array with null element followed by valid array', (ticket: unknown) => `{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[null],"tickets":[${JSON.stringify(ticket)}],"decisions":[],"outbox":[]}`],
    ['earlier invalid disposition tuple followed by valid array', (ticket: unknown) => `{"v":1,"triggers":[],"dispositions":[123],"dispositions":[["tr-1",{"kind":"ignored","at":"2026-12-09T00:00:00.000Z"}]],"threads":[],"tickets":[${JSON.stringify(ticket)}],"decisions":[],"outbox":[]}`],
  ])('matches JSON.parse when an earlier duplicate section value is invalid and the last value is valid (%s)', (_label, buildRaw) => {
    const doc = sampleDoc()
    const kept = { ...doc.tickets[0]!, id: 'kept' }
    const file = join(dir(), 'dup-invalid-earlier.json')
    writeFileSync(file, buildRaw(kept))
    const store = new JsonRepositories(file)
    expect(store.loadError).toBeUndefined()
    expect(store.tickets.get('kept')).toEqual(kept)
    const extra = { ...doc.tickets[0]!, id: 'written-after-load' }
    store.tickets.save(extra)
    const reopened = new JsonRepositories(file)
    expect(reopened.loadError).toBeUndefined()
    expect(reopened.tickets.get('kept')).toEqual(kept)
    expect(reopened.tickets.get('written-after-load')).toEqual(extra)
  })

  it('loads empty v1 store and persists cleanly through JsonRepositories', () => {
    const file = join(dir(), 'empty-v1.json')
    writeFileSync(file, JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets: [], decisions: [], outbox: [] }))
    const store = new JsonRepositories(file)
    expect(store.loadError).toBeUndefined()
    expect(store.tickets.list()).toEqual([])
    const doc = sampleDoc()
    store.tickets.save(doc.tickets[0]!)
    const reopened = new JsonRepositories(file)
    expect(reopened.loadError).toBeUndefined()
    expect(reopened.tickets.get('t-1')).toEqual(doc.tickets[0])
  })

  it.each([
    ['empty file', ''],
    ['truncated object', '{"v":1,"triggers":['],
    ['truncated string', '{"v":1,"triggers":[{"id":"unterminated'],
    ['trailing garbage', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]} garbage'],
    ['trailing comma in array', '{"v":1,"triggers":[,],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['trailing comma after element', '{"v":1,"triggers":[{"id":"a"},],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['trailing comma in object', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[],}'],
    ['missing comma in array', '{"v":1,"triggers":[{"id":"a"} {"id":"b"}],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['non-object root array', '[]'],
    ['non-object root null', 'null'],
    ['wrong version', '{"v":9,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['missing version', '{"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['missing section', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[]}'],
    ['non-array section', '{"v":1,"triggers":{},"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['utf8 BOM prefix', '\uFEFF{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['malformed outbox row', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[],"decisions":[],"outbox":[{}]}'],
    ['malformed disposition tuple', '{"v":1,"triggers":[],"dispositions":[123],"threads":[],"tickets":[],"decisions":[],"outbox":[]}'],
    ['valid earlier section overwritten by null', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[{"id":"kept"}],"tickets":null,"decisions":[],"outbox":[]}'],
    ['valid earlier section overwritten by invalid element', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[{"id":"kept"}],"tickets":[null],"decisions":[],"outbox":[]}'],
    ['invalid JSON syntax in earlier duplicate section', '{"v":1,"triggers":[],"dispositions":[],"threads":[],"tickets":[bad],"tickets":[{"id":"kept"}],"decisions":[],"outbox":[]}'],
  ])('fails closed on %s: sets loadError, clears all maps, and refuses writes without touching disk', (_label, content) => {
    const file = join(dir(), 'bad.json')
    writeFileSync(file, content)
    const store = new JsonRepositories(file)
    expect(store.loadError).toMatch(/superagent store unreadable/)
    expect(store.tickets.list()).toEqual([])
    expect(store.triggers.get('tr-1')).toBeUndefined()
    expect(() => store.atomic(() => { store.tickets.save(sampleDoc().tickets[0]!) })).toThrow(/superagent store unreadable/)
    expect(() => store.tickets.save(sampleDoc().tickets[0]!)).toThrow(/superagent store unreadable/)
    expect(readFileSync(file, 'utf8')).toBe(content)
  })

  it('loads a multi-MiB state.json spanning dozens of 64 KiB chunks without loadError', () => {
    const file = join(dir(), 'large.json')
    const pad = '中文流式解析块边界测试文本。'.repeat(120)
    const tickets = Array.from({ length: 400 }, (_, i) => ({
      id: `t-${i}`, title: `工单 ${i}`, mandate: { scope: `${pad}#${i}`, reason: 'r', triggerId: `tr-${i}` },
      threadKeys: [], createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z',
      inputs: [], undelivered: [], assignments: [],
    }))
    const json = JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets, decisions: [], outbox: [] })
    expect(Buffer.byteLength(json, 'utf8')).toBeGreaterThan(2 * 1024 * 1024)
    writeFileSync(file, json)

    const store = new JsonRepositories(file)
    expect(store.loadError).toBeUndefined()
    expect(store.tickets.countWhere(() => true)).toBe(400)
    expect(store.tickets.get('t-0')?.mandate.scope).toBe(`${pad}#0`)
    expect(store.tickets.get('t-399')?.mandate.scope).toBe(`${pad}#399`)
  })
})
