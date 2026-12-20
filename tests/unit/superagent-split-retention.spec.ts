// @vitest-environment node
/** #1505: the tickets a split still needs stay in the team state whatever their age. */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SplitBook } from '../../src/superagent/host/split.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

describe('#1505 SplitBook.needed', () => {
  it('names the parts of an open parent and every ticket of an unreleased cleanup, and nothing else', () => {
    const book = new SplitBook(join(mkdtempSync(join(tmpdir(), 'sa-split-needed-')), 'split.json'))
    book.record('open', ['open-1', 'open-2'], 'asked', '2026-12-01T00:00:00.000Z')
    book.record('ended', ['ended-1'], 'asked', '2026-12-01T00:00:00.000Z')
    book.cleanup('held', 'trigger-held', ['held-1'], ['t-1'], 'failed')
    book.cleanup('released', 'trigger-released', ['released-1'], ['t-2'], 'failed')
    book.cleanupReleased('trigger-released')
    expect([...book.needed(id => id !== 'ended')].sort()).toEqual(['held', 'held-1', 'open-1', 'open-2'])
  })
})

describe('#1505 retention holds only what an open split needs', () => {
  it('lets the parts of an ended parent, and of a parent gone from the store, go as before', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-split-held-'))
    const host = new SuperagentHost({
      home, stateDir: join(home, 'superagent'), stateKeepDays: 2, now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined }, deliverToSession: () => true, sessionName: (id: string) => id,
      hasTool: () => true, interval: () => () => undefined, teamRoleInPrompt: true, teamRoleResident: () => false,
    } as never)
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
    expect(internals.store.tickets.get('ended-part')).toBeUndefined()
    expect(internals.store.tickets.get('orphan-part')).toBeUndefined()
  })
})
