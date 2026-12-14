import { describe, expect, it } from 'vitest'
import { missingReceiptReturn, sameReceiptReturn } from '../../src/receipt-return-guard.ts'

describe('canvas receipt return contract', () => {
  it('returns the CLI gone exit class and stable code for a missing record', () => {
    expect(missingReceiptReturn()).toMatchObject({ exitCode: 4, code: 'receipt-return-record-missing' })
  })

  it('accepts a reconstructed archive row and rejects a missing or replaced row', () => {
    const row = { taskId: 'task-a', resolvedAt: 100 }
    expect(sameReceiptReturn(row, { ...row })).toBe(true)
    expect(sameReceiptReturn(row, undefined)).toBe(false)
    expect(sameReceiptReturn(row, { ...row, resolvedAt: 101 })).toBe(false)
    expect(sameReceiptReturn(row, { ...row, taskId: 'task-b' })).toBe(false)
  })
})
