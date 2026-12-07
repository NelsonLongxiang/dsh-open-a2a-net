// @vitest-environment node
/** #282 S1: every refusal of /__dsh_a2a/request-recovery carries a code and one next step; status and error text unchanged. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { registerRequestRecoveryFace, requestRecoveryRefusalNext } from '../../src/faces/request-recovery.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

type Handler = (req: unknown, res: unknown) => void
const KNOWN = ['method', 'input', 'revoke-unavailable', 'grant-unavailable', 'owner-proof', 'owner-delegate', 'owner-delegate-scope', 'owner-auth-unavailable', 'on-behalf-of']
const at = new Date('2026-12-07T00:00:00Z')

function mount(recovery: { revoke?: (id: string) => void; grant?: () => Promise<unknown> } = {}) {
  let handler: Handler = () => {}
  registerRequestRecoveryFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) } as never,
    controlRoute: fn => fn,
    readJsonBody: (req, _res, use) => { use((req as { body: Record<string, unknown> }).body) },
    recovery: { revoke: recovery.revoke ?? (() => {}), grant: recovery.grant ?? (async () => ({ id: 'p1' })) } as never,
  })
  return (method: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    handler({ method, url: '/__dsh_a2a/request-recovery', headers, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
}
function delegate(): string {
  const base = mkdtempSync(join(tmpdir(), 'rr-face-'))
  const store = join(base, 'owner-delegates.json')
  configureOwnerDelegates(new OwnerDelegates(store, join(base, 'audit.jsonl'), () => at))
  return issueOwnerDelegate(store, 'coordinator', 30, {
    read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p, t) => { writeFileSync(p, t) },
    random: () => ({ token: `dshod_${'z'.repeat(40)}`, id: 'd1' }),
    now: () => at,
  }).token
}
const safe = (next: unknown) => { expect(typeof next).toBe('string'); expect(String(next).length).toBeGreaterThan(10); expect(String(next)).not.toMatch(/dshod_|\/Users\/|C:\\|SECRET/i) }

describe('#282 S1 request-recovery refusals carry one next step', () => {
  afterEach(() => { configureOwnerDelegates(undefined as never) })
  it('the mapper gives a distinct step for every code it names, and a safe fallback', () => {
    const fallback = requestRecoveryRefusalNext('some-future-code')
    const seen = new Set<string>()
    for (const code of KNOWN) { const next = requestRecoveryRefusalNext(code); safe(next); expect(next, code).not.toBe(fallback); seen.add(next) }
    expect(seen.size).toBe(KNOWN.length)
  })
  it('a method other than POST: 405, code method, same error text', async () => {
    expect(await mount()('GET')).toEqual({ status: 405, body: { ok: false, code: 'method', error: 'POST owner reconciliation only', next: requestRecoveryRefusalNext('method') } })
  })
  it('a POST without the browser owner or a delegate carries the owner-proof step', async () => {
    const out = await mount()('POST', { action: 'revoke', request_id: 'r1' })
    expect(out.status).toBe(401)
    expect(out.body).toMatchObject({ ok: false, code: 'owner-proof', next: requestRecoveryRefusalNext('owner-proof') })
  })
  it('malformed input: 400, code input; a revoke the runtime cannot honour: 409 revoke-unavailable', async () => {
    const h = { [OWNER_DELEGATE_HEADER]: delegate() }
    const call = mount({ revoke: () => { throw Error('gone') } })
    expect(await call('POST', { action: 'grant', reconciliation: 'x' }, h)).toEqual({ status: 400, body: { ok: false, code: 'input', error: 'original proposal and explicit receiver-owner reconciliation required', next: requestRecoveryRefusalNext('input') } })
    expect(await call('POST', { action: 'revoke', request_id: 'r1' }, h)).toEqual({ status: 409, body: { ok: false, code: 'revoke-unavailable', error: 'original grant unavailable', next: requestRecoveryRefusalNext('revoke-unavailable') } })
  })
  it('a grant without evidence: 409 grant-unavailable; a granted permit and a done revoke carry no next', async () => {
    const h = { [OWNER_DELEGATE_HEADER]: delegate() }
    const refused = mount({ grant: async () => { throw Error('no evidence') } })
    expect(await refused('POST', { action: 'grant', proposal: {}, reconciliation: 'ok', checked_not_admitted: true }, h)).toEqual({ status: 409, body: { ok: false, code: 'grant-unavailable', error: 'original reconciliation, principal or receiver evidence unavailable; no permission issued', next: requestRecoveryRefusalNext('grant-unavailable') } })
    const fine = mount()
    const granted = await fine('POST', { action: 'grant', proposal: {}, reconciliation: 'ok', checked_not_admitted: true }, h)
    expect(granted).toMatchObject({ status: 200, body: { ok: true } })
    expect(granted.body.next).toBeUndefined()
    const revoked = await fine('POST', { action: 'revoke', request_id: 'r1' }, h)
    expect(revoked).toEqual({ status: 200, body: { ok: true } })
  })
})
