// @vitest-environment node
/** #1210: a void record says which way it was taken, and a delegate's record can be matched with its audit line. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { deliveryFingerprint } from '../../src/task-delivery.ts'
import { receiptCapacityRefusalNext, registerReceiptCapacityFace } from '../../src/faces/receipt-capacity.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

const SESSION = 'session-aaaaaaaa11112222'
const at = Date.parse('2026-12-07T00:00:00.000Z')
const owner = { browserPeer: { id: 'peer-owner' }, admit: () => ({ peer: { id: 'peer-owner' } }) }

function ledgerWithOrphans() {
  const file = join(mkdtempSync(join(tmpdir(), 'void-actor-')), 'tasks.json')
  const ledger = new TaskLedger(file, { now: () => at })
  for (const taskId of ['orphan-a', 'orphan-b']) {
    ledger.reserveDelivery({ version: 1, taskId, messageId: 'm-' + taskId, sessionId: SESSION, fingerprint: deliveryFingerprint(SESSION, taskId), taskExpected: true, createdAt: at, state: 'reserved' })
    ledger.updateDelivery(taskId, 'enqueued'); ledger.updateDelivery(taskId, 'claimed')
  }
  return { ledger, file, reload: () => new TaskLedger(file, { now: () => at }) }
}

function delegateBook(auditBroken = false) {
  const base = mkdtempSync(join(tmpdir(), 'void-delegate-'))
  const auditPath = join(base, 'audit.jsonl'), store = join(base, 'owner-delegates.json')
  if (auditBroken) mkdirSync(auditPath)
  configureOwnerDelegates(new OwnerDelegates(store, auditPath, () => new Date(at)))
  const token = issueOwnerDelegate(store, 'coordinator', 30, {
    read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p, t) => { writeFileSync(p, t) },
    random: () => ({ token: `dshod_${'z'.repeat(40)}`, id: 'd7' }),
    now: () => new Date(at),
  }).token
  return { token, audit: () => readOwnerDelegateAudit(auditPath) }
}

function face(ledger: TaskLedger) {
  let handler: (req: unknown, res: unknown) => void = () => {}
  registerReceiptCapacityFace({ register: (row: { handler: typeof handler }) => { handler = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => owner } as never,
    controlRoute: fn => fn,
    readJsonBody: (req, _res, use) => { use((req as { body: Record<string, unknown> }).body) },
    ledger, logger: { info: () => {} },
  })
  return (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const sent: { status?: number; body?: Record<string, unknown> } = {}
    handler({ method: 'POST', url: '/__dsh_a2a/receipt-capacity/void', headers, body }, { writeHead: (s: number) => { sent.status = s }, end: (b: string) => { sent.body = JSON.parse(b) as Record<string, unknown> } })
    return sent
  }
}
const voids = (ledger: TaskLedger) => ledger.receiptCapacityState(0).voids

afterEach(() => { configureOwnerDelegates(undefined as never) })

describe('#1210 the void record names the way taken', () => {
  it('the logged-in browser owner: by owner-browser, no delegate id, no delegate audit line', () => {
    const { ledger, reload } = ledgerWithOrphans()
    const book = delegateBook()
    expect(face(ledger)({ task_ids: ['orphan-a'], reason: 'stale' }).status).toBe(200)
    expect(voids(ledger)).toEqual([{ taskId: 'orphan-a', sessionId: SESSION, at, reason: 'stale', by: 'owner-browser' }])
    expect(voids(reload())).toEqual(voids(ledger))
    expect(book.audit()).toEqual([])
  })

  it('a delivery says when it came to its state, also after a new start, and one that an older version wrote says nothing of it', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'void-when-')), 'tasks.json'), m = { now: at }, opens = (): TaskLedger => new TaskLedger(file, { now: () => m.now }), ledger = opens(), when = (one: TaskLedger) => one.deliveryFor('orphan-a')?.changedAt
    ledger.reserveDelivery({ version: 1, taskId: 'orphan-a', messageId: 'm', sessionId: SESSION, fingerprint: deliveryFingerprint(SESSION, 'x'), taskExpected: true, createdAt: at, state: 'reserved' }); expect(when(ledger)).toBeUndefined(); expect(when(opens())).toBeUndefined()
    m.now = at + 1_000; ledger.updateDelivery('orphan-a', 'enqueued'); expect(when(opens())).toBe(at + 1_000)
    m.now = at + 2_000; ledger.voidOrphanDeliveries(['orphan-a'], 'stale', { by: 'owner-browser' }); expect(opens().deliveryFor('orphan-a')).toMatchObject({ state: 'failed', changedAt: at + 2_000 })
  })

  it('a delegate token: by owner-delegate with the id its audit line carries, and the line names the ids asked for', () => {
    const { ledger, reload } = ledgerWithOrphans()
    const book = delegateBook()
    const headers = { [OWNER_DELEGATE_HEADER]: book.token, [ON_BEHALF_OF_HEADER]: JSON.stringify({ id: 'u1', name: 'Someone' }) }
    expect(face(ledger)({ task_ids: ['orphan-b', 'nope'], reason: 'stale' }, headers).status).toBe(200)
    expect(voids(ledger)).toEqual([{ taskId: 'orphan-b', sessionId: SESSION, at, reason: 'stale', by: 'owner-delegate', delegateId: 'd7' }])
    expect(voids(reload())).toEqual(voids(ledger))
    expect(book.audit()).toEqual([expect.objectContaining({ id: 'd7', name: 'coordinator', method: 'POST', path: '/__dsh_a2a/receipt-capacity/void', action: 'receipt-capacity.void', task_ids: ['orphan-b', 'nope'], onBehalfOf: { id: 'u1', name: 'Someone' } })])
  })

  it('a refused body leaves no audit line and voids nothing', () => {
    const { ledger } = ledgerWithOrphans()
    const book = delegateBook()
    expect(face(ledger)({ task_ids: [], reason: 'stale' }, { [OWNER_DELEGATE_HEADER]: book.token }).status).toBe(400)
    expect(book.audit()).toEqual([])
    expect(voids(ledger)).toEqual([])
  })

  it('an audit line that cannot be written: 503 with the same body as before, nothing voided', () => {
    const { ledger } = ledgerWithOrphans()
    const book = delegateBook(true)
    expect(face(ledger)({ task_ids: ['orphan-a'], reason: 'stale' }, { [OWNER_DELEGATE_HEADER]: book.token })).toEqual({ status: 503, body: { ok: false, status: 503, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。', next: receiptCapacityRefusalNext('owner-delegate-audit') } })
    expect(voids(ledger)).toEqual([])
    expect(ledger.deliveryFor('orphan-a')).toMatchObject({ state: 'claimed' })
  })

  it('restore keeps rows written before #1210 as they are and drops a row whose way cannot be read', () => {
    const { ledger, file, reload } = ledgerWithOrphans()
    ledger.voidOrphanDeliveries(['orphan-a'], 'old', { by: 'owner-browser' })
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { deliveryVoids: Array<Record<string, unknown>> }
    const row = snapshot.deliveryVoids[0]!
    snapshot.deliveryVoids = [row, { ...row, taskId: 'no-id', by: 'owner-delegate' }, { ...row, taskId: 'empty-id', by: 'owner-delegate', delegateId: '' }, { ...row, taskId: 'long-id', by: 'owner-delegate', delegateId: 'x'.repeat(81) }, { ...row, taskId: 'other', by: 'someone' }, { ...row, taskId: 'good', by: 'owner-delegate', delegateId: 'd7' }]
    writeFileSync(file, JSON.stringify(snapshot))
    expect(voids(reload()).map(v => [v.taskId, v.by])).toEqual([['orphan-a', 'owner-browser'], ['good', 'owner-delegate']])
  })
})
