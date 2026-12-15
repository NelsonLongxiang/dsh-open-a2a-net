// @vitest-environment node
/** #57 方案 A 计数探针（研判 7475713822 第 3 节）：转发行结清/作废的终身计数，持久化、不随归档裁剪。 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { TaskLedger, countForwarded, parseForwardCounts, EMPTY_FORWARD_COUNTS, type SettlementJudge, type TaskRecord } from '../../src/task-ledger.ts'

const judge = (ok: boolean): SettlementJudge => ({
  enforce: false,
  settler: { caller: 'dsh/99999999', proof: 'origin-claim', ingress: 'wire' },
  check: (_row: TaskRecord) => (ok ? { ok: true, role: 'target' } : { ok: false, reason: 'settler-off-chain' }),
})
const forward = (l: TaskLedger, id: string) => l.track(id, 'dsh/bbbbbbbb', 'http://peer', undefined, undefined, { kind: 'cli', id: 'seat/aabbccddeeff0011' }, { forwarded: true, peerKey: 'peer-key', peerHost: 'peer-host' })
const settle = (l: TaskLedger, id: string, onChain = true) => expect(l.resolveFromMessage(`[A2A receipt] task ${id} done`, judge(onChain))).toBeDefined()

describe('countForwarded (#57)', () => {
  it('only forwarded rows count; a receipt settles on or off the chain, cancel/abandon is refused, echo and eviction are neither', () => {
    const z = { ...EMPTY_FORWARD_COUNTS }
    expect(countForwarded(z, { endedBy: 'receipt', settledBy: { caller: 'x', chain_role: 'target' } as never })).toEqual(z)
    expect(countForwarded(z, { forwarded: true, endedBy: 'receipt', settledBy: { caller: 'x', chain_role: 'target' } as never })).toEqual({ ...z, settled: 1, settledOnChain: 1 })
    expect(countForwarded(z, { forwarded: true, endedBy: 'receipt', settledBy: { caller: 'x', chain_role: 'off-chain' } as never })).toEqual({ ...z, settled: 1, settledOffChain: 1 })
    expect(countForwarded(z, { forwarded: true, endedBy: 'receipt' })).toEqual({ ...z, settled: 1, settledOffChain: 1 })
    for (const end of ['cancelled', 'abandoned'] as const) expect(countForwarded(z, { forwarded: true, endedBy: end })).toEqual({ ...z, refused: 1 })
    for (const end of ['echo', 'evicted'] as const) expect(countForwarded(z, { forwarded: true, endedBy: end })).toEqual(z)
  })
  it('an older tasks.json without the block, or a malformed one, reads as zeros', () => {
    expect(parseForwardCounts(undefined)).toEqual(EMPTY_FORWARD_COUNTS)
    expect(parseForwardCounts({ settled: -1, settledOnChain: 1.5, refused: '2' })).toEqual(EMPTY_FORWARD_COUNTS)
    expect(parseForwardCounts({ dispatched: 9, settled: 3, settledOnChain: 2, settledOffChain: 1, refused: 4 })).toEqual({ dispatched: 9, settled: 3, settledOnChain: 2, settledOffChain: 1, refused: 4 })
  })
})

describe('TaskLedger.forwardTotals (#57)', () => {
  it('P1: a new ledger is all zeros and writes no block', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fwd-')), 'tasks.json')
    const l = new TaskLedger(path)
    expect(l.forwardTotals()).toEqual(EMPTY_FORWARD_COUNTS)
    l.track('plain', 'dsh/bbbbbbbb', 'http://peer')
    settle(l, 'plain')
    expect(JSON.parse(readFileSync(path, 'utf8')).forwardCounts).toBeUndefined()
  })
  it('P2a: booking a forwarded row counts once before it settles; an idempotent replay adds nothing', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fwd-')), 'tasks.json')
    const l = new TaskLedger(path)
    forward(l, 'fwd-pending')
    forward(l, 'fwd-pending')
    l.track('route-pending', 'dsh/bbbbbbbb', 'http://peer')
    expect(l.forwardTotals()).toEqual({ dispatched: 1, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
    expect(JSON.parse(readFileSync(path, 'utf8')).forwardCounts).toEqual({ dispatched: 1, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
    expect(new TaskLedger(path).forwardTotals().dispatched).toBe(1)
  })
  it('P2c: a receiptless booking (a sync-answered forward) counts as dispatched too', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fwd-')), 'tasks.json')
    const l = new TaskLedger(path)
    l.trackReceiptless('fwd-sync', 'beta/canvas/ops', 'http://peer', undefined, undefined, { kind: 'cli', id: 'seat/aabbccddeeff0011' }, { forwarded: true, peerKey: 'peer-key', peerHost: 'peer-host' })
    l.trackReceiptless('fwd-sync', 'beta/canvas/ops', 'http://peer', undefined, undefined, { kind: 'cli', id: 'seat/aabbccddeeff0011' }, { forwarded: true, peerKey: 'peer-key', peerHost: 'peer-host' })
    l.trackReceiptless('plain-sync', 'beta/canvas/ops', 'http://peer')
    expect(l.forwardTotals()).toEqual({ dispatched: 1, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 })
    expect(new TaskLedger(path).forwardTotals().dispatched).toBe(1)
  })
  it('P2b: old and malformed counter blocks read dispatched as zero', () => {
    expect(parseForwardCounts({ settled: 2, settledOnChain: 1, settledOffChain: 1, refused: 0 })).toEqual({ dispatched: 0, settled: 2, settledOnChain: 1, settledOffChain: 1, refused: 0 })
    expect(parseForwardCounts({ dispatched: -1, settled: 2 }).dispatched).toBe(0)
  })
  it('P2/P3: a forwarded row settled on the chain counts; a plain cross-host route does not', () => {
    const l = new TaskLedger('')
    forward(l, 'fwd-1'); settle(l, 'fwd-1')
    l.track('route-1', 'dsh/bbbbbbbb', 'http://peer'); settle(l, 'route-1')
    expect(l.forwardTotals()).toEqual({ dispatched: 1, settled: 1, settledOnChain: 1, settledOffChain: 0, refused: 0 })
  })
  it('P4: an off-chain settle and a cancelled forward land in their own counts', () => {
    const l = new TaskLedger('')
    forward(l, 'fwd-off'); settle(l, 'fwd-off', false)
    forward(l, 'fwd-x'); l.cancel('fwd-x', 'owner cancelled')
    expect(l.forwardTotals()).toEqual({ dispatched: 2, settled: 1, settledOnChain: 0, settledOffChain: 1, refused: 1 })
  })
  it('P5: the counts survive a restart', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fwd-')), 'tasks.json')
    const l = new TaskLedger(path)
    forward(l, 'fwd-1'); settle(l, 'fwd-1')
    forward(l, 'fwd-2'); settle(l, 'fwd-2', false)
    expect(new TaskLedger(path).forwardTotals()).toEqual({ dispatched: 2, settled: 2, settledOnChain: 1, settledOffChain: 1, refused: 0 })
  })
  it('P6: past the archive cap the counts stay lifetime totals', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fwd-')), 'tasks.json')
    const l = new TaskLedger(path, { archiveCap: 2 })
    for (let i = 0; i < 5; i++) { forward(l, `fwd-${String(i)}`); settle(l, `fwd-${String(i)}`) }
    expect(l.archive()).toHaveLength(2)
    expect(l.forwardTotals().settled).toBe(5)
    expect(new TaskLedger(path, { archiveCap: 2 }).forwardTotals().settled).toBe(5)
  })
})
