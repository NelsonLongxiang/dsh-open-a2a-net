type ReturnIdentity = { taskId: string; resolvedAt?: number }

export function sameReceiptReturn(original: ReturnIdentity, current: ReturnIdentity | undefined): boolean {
  if (original.resolvedAt === undefined) return original === current
  return current?.taskId === original.taskId && current.resolvedAt === original.resolvedAt
}

export function missingReceiptReturn(): Error & { exitCode: number; code: string } {
  return Object.assign(new Error('original canvas receipt return has no inbound ledger record'), {
    exitCode: 4, code: 'receipt-return-record-missing',
  })
}
