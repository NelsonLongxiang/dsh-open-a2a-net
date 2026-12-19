// @vitest-environment node
/** #282 S1: every refusal of /__dsh_a2a/receipt-capacity/void carries a code and one next step; status and error unchanged. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { receiptCapacityRefusalNext, registerReceiptCapacityFace } from '../../src/faces/receipt-capacity.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

type Handler = (req: unknown, res: unknown) => void
const at = new Date('2026-12-07T00:00:00Z')
const NOT_LOGGED_IN = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }
const INPUT_ERROR = 'task_ids: 1 to 64 task ids from receiptCapacity.holders; reason: why, at most 200 characters'

function mount(connection: unknown = NOT_LOGGED_IN) {
  let handler: Handler = () => {}
  const voided = vi.fn((ids: string[]) => ({ voided: ids, skipped: [] }))
  registerReceiptCapacityFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => connection } as never,
    controlRoute: fn => fn,
    readJsonBody: (req, _res, use) => { use((req as { body: Record<string, unknown> }).body) },
    ledger: { voidOrphanDeliveries: voided, receiptCapacityState: () => ({ cap: 64, owed: 0, retained: 0, available: 64 }) } as never,
    logger: { info: () => {} },
  })
  const call = (method: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    handler({ method, url: '/__dsh_a2a/receipt-capacity/void', headers, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
  return { call, voided }
}

function delegate(scope?: readonly string[], auditBroken = false): string {
  const base = mkdtempSync(join(tmpdir(), 'rc-face-'))
  if (auditBroken) mkdirSync(join(base, 'audit.jsonl'))
  const store = join(base, 'owner-delegates.json')
  configureOwnerDelegates(new OwnerDelegates(store, join(base, 'audit.jsonl'), () => at))
  return issueOwnerDelegate(store, 'coordinator', 30, {
    read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p, t) => { writeFileSync(p, t) },
    random: () => ({ token: `dshod_${'z'.repeat(40)}`, id: 'd1' }),
    now: () => at,
  }, scope as never).token
}
const ok = { task_ids: ['direct-1'], reason: 'orphaned' }

afterEach(() => { configureOwnerDelegates(undefined as never) })

describe('#282 S1 receipt-capacity void refusals carry one next step', () => {
  it('the mapper, the face and the owner proof name the same codes, each with its own step', () => {
    const face = readFileSync('src/faces/receipt-capacity.ts', 'utf8')
    const proof = readFileSync('src/superagent/host/owner-proof.ts', 'utf8')
    const cases = [...face.matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!)
    const own = [...face.matchAll(/refuse\('([a-z-]+)'/g)].map(m => m[1]!)
    const proofCodes = [...(/readonly code: ((?:'[a-z-]+'(?: \| )?)+)/.exec(proof)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map(m => m[1]!)
    expect(proofCodes.length).toBeGreaterThan(3)
    // owner-delegate answered with 503 is the audit failure, which needs a different step.
    expect([...new Set([...own, ...proofCodes, 'owner-delegate-audit'])].sort()).toEqual([...cases].sort())
    const fallback = receiptCapacityRefusalNext('some-future-code')
    const steps = cases.map(receiptCapacityRefusalNext)
    expect(new Set([...steps, fallback]).size).toBe(cases.length + 1)
    for (const step of steps) expect(step).not.toMatch(/dshod_|\/Users\/|C:\\/)
  })

  it('a method other than POST: 405, code method, same error text', async () => {
    expect(await mount().call('GET')).toEqual({ status: 405, body: { ok: false, code: 'method', error: 'POST {task_ids, reason} from the owner browser, or with an unscoped owner delegate token on a request that passes the control guard', next: receiptCapacityRefusalNext('method') } })
  })

  it('every malformed body: 400, code input, and nothing is voided', async () => {
    const h = { [OWNER_DELEGATE_HEADER]: delegate() }
    const { call, voided } = mount()
    for (const body of [{}, { ...ok, extra: 1 }, { ...ok, task_ids: [] }, { ...ok, task_ids: Array.from({ length: 65 }, (_, i) => `t${String(i)}`) }, { ...ok, task_ids: ['has space'] }, { ...ok, reason: ' ' }, { ...ok, reason: 'x'.repeat(201) }])
      expect(await call('POST', body, h), JSON.stringify(body)).toEqual({ status: 400, body: { ok: false, code: 'input', error: INPUT_ERROR, next: receiptCapacityRefusalNext('input') } })
    expect(voided).not.toHaveBeenCalled()
  })

  it('each owner-proof refusal keeps its status, code and error and gains its step; nothing is voided', async () => {
    const check = async (connection: unknown, headers: Record<string, string>, status: number, code: string, step = code) => {
      const { call, voided } = mount(connection)
      const out = await call('POST', ok, headers)
      expect(out, step).toMatchObject({ status, body: { ok: false, status, code, next: receiptCapacityRefusalNext(step) } })
      expect(String(out.body.error).length).toBeGreaterThan(0)
      expect(voided).not.toHaveBeenCalled()
    }
    await check(NOT_LOGGED_IN, {}, 401, 'owner-proof')
    await check({}, {}, 503, 'owner-auth-unavailable')
    delegate()
    await check(NOT_LOGGED_IN, { [OWNER_DELEGATE_HEADER]: 'dshod_' + 'q'.repeat(40) }, 403, 'owner-delegate')
    await check(NOT_LOGGED_IN, { [OWNER_DELEGATE_HEADER]: delegate(['session.list']) }, 403, 'owner-delegate-scope')
    await check(NOT_LOGGED_IN, { [OWNER_DELEGATE_HEADER]: delegate(undefined, true) }, 503, 'owner-delegate', 'owner-delegate-audit')
    await check(NOT_LOGGED_IN, { [OWNER_DELEGATE_HEADER]: delegate(), [ON_BEHALF_OF_HEADER]: 'not json' }, 400, 'on-behalf-of')
  })

  it('a done void carries neither code nor next', async () => {
    const owner = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }
    expect(await mount(owner).call('POST', ok)).toEqual({ status: 200, body: { ok: true, voided: ['direct-1'], skipped: [], receiptCapacity: { cap: 64, owed: 0, retained: 0, available: 64 } } })
  })
})
