// @vitest-environment node
/** TaskLedger.outboundStanding: where a request this host sent stands in the book (owed, dead-lettered, archived, unknown). */
import { describe, expect, it } from 'vitest'
import { TaskLedger } from '../../src/task-ledger.ts'

describe('TaskLedger.outboundStanding', () => {
  it('is unknown for a task the book never saw', () => {
    expect(new TaskLedger('').outboundStanding('nothing')).toBeUndefined()
  })

  it('is pending while owed, dead once overdue (without writing the sweep), archived once a receipt ended it', () => {
    let now = 1000
    const ledger = new TaskLedger('', { now: () => now, staleTtlMs: 1000 })
    ledger.track('direct-out', 'team/x', 'local')
    expect(ledger.outboundStanding('direct-out')).toBe('pending')
    now = 2500
    expect(ledger.outboundStanding('direct-out')).toBe('dead')
    expect(ledger.find('direct-out')).toMatchObject({ status: 'pending' }) // a read; the sweep is not run here
    expect(ledger.resolveFromMessage('[A2A receipt] task direct-out 对方拒收：不在服务范围')).toBeDefined()
    expect(ledger.outboundStanding('direct-out')).toBe('archived')
  })

  it('is dead for a row the sweep already dead-lettered', () => {
    let now = 1000
    const ledger = new TaskLedger('', { now: () => now, staleTtlMs: 1000 })
    ledger.track('direct-out', 'team/x', 'local')
    now = 3000
    expect(ledger.list().find(row => row.taskId === 'direct-out')).toMatchObject({ status: 'dead' })
    expect(ledger.outboundStanding('direct-out')).toBe('dead')
  })

  it('is archived after an abandon', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-out', 'team/x', 'local')
    expect(ledger.abandon('direct-out', 'caller gave up')).toMatchObject({ outcome: 'cleared' })
    expect(ledger.outboundStanding('direct-out')).toBe('archived')
  })

  it('does not speak for a request this host received', () => {
    const ledger = new TaskLedger('')
    ledger.trackInbound('direct-in', 'dsh', 'dsh-host-x-00000000', undefined, true, 'Inbound ask')
    expect(ledger.outboundStanding('direct-in')).toBeUndefined()
    ledger.resolveFromMessage('[A2A receipt] task direct-in done')
    expect(ledger.outboundStanding('direct-in')).toBeUndefined()
  })
})
