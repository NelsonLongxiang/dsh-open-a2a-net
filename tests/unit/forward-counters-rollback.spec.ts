// @vitest-environment node
/** #57 follow-up (node-a review 7482910235, F7): a ledger write that fails restores the forward counts with the rest of the snapshot. */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'

const disk = vi.hoisted(() => ({ fail: false }))
vi.mock('../../src/task-ledger-persistence.ts', async original => {
  const actual = await original<typeof import('../../src/task-ledger-persistence.ts')>()
  return { ...actual, writeTaskLedger: (path: string, bytes: string) => { if (disk.fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return actual.writeTaskLedger(path, bytes) } }
})
import { TaskLedger, type SettlementJudge, type TaskRecord } from '../../src/task-ledger.ts'

afterEach(() => { disk.fail = false })
const judge: SettlementJudge = { enforce: false, settler: { caller: 'dsh/99999999', proof: 'origin-claim', ingress: 'wire' }, check: (_row: TaskRecord) => ({ ok: true, role: 'target' }) }
const forward = (l: TaskLedger, id: string) => l.track(id, 'dsh/bbbbbbbb', 'http://peer', undefined, undefined, { kind: 'cli', id: 'seat/aabbccddeeff0011' }, { forwarded: true, peerKey: 'peer-key', peerHost: 'peer-host' })

describe('#57 forward counts under a failing ledger write', () => {
  it('a settle whose write fails leaves the counts as they were, and the retry counts once', () => {
    const l = new TaskLedger(join(mkdtempSync(join(tmpdir(), 'fwd-rb-')), 'tasks.json'))
    forward(l, 'fwd-1'); forward(l, 'fwd-2')
    expect(l.resolveFromMessage('[A2A receipt] task fwd-1 done', judge)).toBeDefined()
    const settledOnce = l.forwardTotals()
    expect(settledOnce).toMatchObject({ settled: 1, settledOnChain: 1 })
    disk.fail = true
    expect(() => l.resolveFromMessage('[A2A receipt] task fwd-2 done', judge)).toThrow()
    expect(l.forwardTotals()).toEqual(settledOnce)
    disk.fail = false
    expect(l.resolveFromMessage('[A2A receipt] task fwd-2 done', judge)).toBeDefined()
    expect(l.forwardTotals()).toMatchObject({ settled: 2, settledOnChain: 2 })
  })
  it('a booking whose write fails counts nothing, and the retry counts the forward once', () => {
    const l = new TaskLedger(join(mkdtempSync(join(tmpdir(), 'fwd-rb-')), 'tasks.json'))
    disk.fail = true
    expect(() => forward(l, 'fwd-book')).toThrow()
    expect(l.forwardTotals()).toEqual({ dispatched: 0, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
    expect(l.list()).toEqual([])
    disk.fail = false
    forward(l, 'fwd-book')
    expect(l.forwardTotals().dispatched).toBe(1)
    expect(l.list()).toHaveLength(1)
  })
})
