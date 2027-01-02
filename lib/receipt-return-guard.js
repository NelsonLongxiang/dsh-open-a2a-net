export function sameReceiptReturn(original, current) {
    if (original.resolvedAt === undefined)
        return original === current;
    return current?.taskId === original.taskId && current.resolvedAt === original.resolvedAt;
}
export function missingReceiptReturn() {
    return Object.assign(new Error('original canvas receipt return has no inbound ledger record'), {
        exitCode: 4, code: 'receipt-return-record-missing',
    });
}
