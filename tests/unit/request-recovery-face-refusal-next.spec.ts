// @vitest-environment node
/** #282 S1: every refusal of /__dsh_a2a/request-recovery carries a code and one next step; status and error text unchanged. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { RequestRecoveryStore, signRecoveryProposal, recoveryFingerprint, type RecoveryBinding } from '../../src/request-recovery.ts'
import { ON_BEHALF_OF_HEADER } from '../../src/superagent/host/owner-delegate-scope.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { grantRefusalCode, registerRequestRecoveryFace, requestRecoveryRefusalNext, revokeRefusalCode } from '../../src/faces/request-recovery.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

type Handler = (req: unknown, res: unknown) => void
const KNOWN = ['method', 'input', 'revoke-unknown', 'revoke-unavailable', 'grant-final', 'grant-admitted', 'grant-capacity', 'grant-unavailable', 'owner-proof', 'owner-delegate', 'owner-delegate-audit', 'owner-delegate-scope', 'owner-auth-unavailable', 'on-behalf-of']
const at = new Date('2026-12-07T00:00:00Z')

function mount(recovery: { revoke?: (id: string) => void; grant?: (proposal: unknown, reconciliation: string, checked: boolean) => Promise<unknown> } = {}, connection: unknown = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) {
  let handler: Handler = () => {}
  registerRequestRecoveryFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => connection } as never,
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
function delegate(scope?: readonly string[], auditDir = false): string {
  const base = mkdtempSync(join(tmpdir(), 'rr-face-'))
  if (auditDir) mkdirSync(join(base, 'audit.jsonl'))
  const store = join(base, 'owner-delegates.json')
  configureOwnerDelegates(new OwnerDelegates(store, join(base, 'audit.jsonl'), () => at))
  return issueOwnerDelegate(store, 'coordinator', 30, {
    read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p, t) => { writeFileSync(p, t) },
    random: () => ({ token: `dshod_${'z'.repeat(40)}`, id: 'd1' }),
    now: () => at,
  }, scope as never).token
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

// Review 7483355058: each step checked against what the real journal and delegate book do.
const k = () => generateKeyPairSync('ed25519').privateKey
const pk = (x: ReturnType<typeof k>) => createPublicKey(x).export({ format: 'der', type: 'spki' }).toString('base64')
function journal() {
  const sender = k(), receiver = k(), cli = k()
  const now = 1_700_000_000_000
  const file = join(mkdtempSync(join(tmpdir(), 'rr-journal-')), 'recovery.json')
  const store = new RequestRecoveryStore(file, () => now)
  const binding: RecoveryBinding = { version: 1, requestId: 'rr-original', ticketId: 'ticket', originalCards: ['card-first'], originalTasks: ['direct-first'], approvalDigest: 'a'.repeat(64), approvalAt: new Date(now - 1000).toISOString(), senderReconciliation: 'sender owner checked the original attempt and principal', caller: 'superagent-team/0123456789abcdef', cliKey: pk(cli), senderHome: 'https://sender.test', senderKey: pk(sender), receiverHome: 'https://receiver.test', receiverKey: pk(receiver), receiverSession: 'session-aaaaaaaa11112222', target: 'beta/aaaaaaaa', message: 'exact original body', taskId: 'recover-original', contextId: 'recovery-original' }
  const proposal = signRecoveryProposal(binding, sender)
  const recovery = { revoke: (id: string) => { store.revoke(id) }, grant: async (pr: unknown, rec: string, checked: boolean) => store.grant(pr, receiver, rec, checked) }
  return { file, store, binding, proposal, recovery, state: () => store.outcome(binding.taskId, recoveryFingerprint(binding)) }
}
const grantBody = (proposal: unknown) => ({ action: 'grant', proposal, reconciliation: 'receiver owner checked the original attempt', checked_not_admitted: true })

describe('#282 S1 request-recovery: the step matches what the journal really did (review 7483355058)', () => {
  afterEach(() => { configureOwnerDelegates(undefined as never) })
  it('must-fix 1: a revoke blocked by a stale journal lock says the grant may still be valid, and it is; an id never granted says nothing to revoke', async () => {
    const j = journal(), h = { [OWNER_DELEGATE_HEADER]: delegate() }
    const call = mount(j.recovery)
    expect(await call('POST', grantBody(j.proposal), h)).toMatchObject({ status: 200, body: { ok: true } })
    writeFileSync(j.file + '.lock', 'stale')
    const blocked = await call('POST', { action: 'revoke', request_id: j.binding.requestId }, h)
    expect(blocked).toEqual({ status: 409, body: { ok: false, code: 'revoke-unavailable', error: 'original grant unavailable', next: requestRecoveryRefusalNext('revoke-unavailable') } })
    expect(String(blocked.body.next)).toMatch(/NOT revoked/)
    expect(j.state()).toBe('ready')
    rmSync(j.file + '.lock')
    expect(await call('POST', { action: 'revoke', request_id: 'rr-never-granted' }, h)).toMatchObject({ status: 409, body: { code: 'revoke-unknown', next: requestRecoveryRefusalNext('revoke-unknown') } })
    expect(await call('POST', { action: 'revoke', request_id: j.binding.requestId }, h)).toEqual({ status: 200, body: { ok: true } })
    expect(revokeRefusalCode(Error('unknown recovery request'))).toBe('revoke-unknown')
  })
  it('must-fix 2: a delegate token scoped to every owner action is still refused here, and the step says to use the browser owner, not another scope', async () => {
    const all = ['session.list', 'session.read', 'session.prompt', 'session.stop', 'team.read', 'decision.decide', 'deliverable.score', 'lesson.read', 'builder.read', 'builder.request', 'builder.review', 'builder.withdraw']
    const out = await mount()('POST', { action: 'revoke', request_id: 'r1' }, { [OWNER_DELEGATE_HEADER]: delegate(all) })
    expect(out).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate-scope', next: requestRecoveryRefusalNext('owner-delegate-scope') } })
    expect(String(out.body.next)).toMatch(/cannot be used here/)
    expect(String(out.body.next)).not.toMatch(/whose scope includes/)
  })
  it('must-fix 3: a live token whose audit cannot be written gets the audit step, not "present a live token"; an unknown token gets the token step', async () => {
    const audit = await mount()('POST', { action: 'revoke', request_id: 'r1' }, { [OWNER_DELEGATE_HEADER]: delegate(undefined, true) })
    expect(audit).toMatchObject({ status: 503, body: { ok: false, code: 'owner-delegate', next: requestRecoveryRefusalNext('owner-delegate-audit') } })
    delegate()
    const unknown = await mount()('POST', { action: 'revoke', request_id: 'r1' }, { [OWNER_DELEGATE_HEADER]: 'dshod_' + 'q'.repeat(40) })
    expect(unknown).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate', next: requestRecoveryRefusalNext('owner-delegate') } })
  })
  it('the other owner-proof refusals through the face: a bad on-behalf-of header, and a host without the owner auth service', async () => {
    const bad = await mount()('POST', { action: 'revoke', request_id: 'r1' }, { [OWNER_DELEGATE_HEADER]: delegate(), [ON_BEHALF_OF_HEADER]: 'not json' })
    expect(bad).toMatchObject({ status: 400, body: { code: 'on-behalf-of', next: requestRecoveryRefusalNext('on-behalf-of') } })
    const down = await mount({}, {})('POST', { action: 'revoke', request_id: 'r1' })
    expect(down).toMatchObject({ status: 503, body: { code: 'owner-auth-unavailable', next: requestRecoveryRefusalNext('owner-auth-unavailable') } })
  })
  it('must-fix 4: re-granting a revoked grant is final and the step does not say to resend; admission evidence and a full journal get their own steps', async () => {
    const j = journal(), h = { [OWNER_DELEGATE_HEADER]: delegate() }
    const call = mount(j.recovery)
    expect(await call('POST', grantBody(j.proposal), h)).toMatchObject({ status: 200 })
    expect(await call('POST', { action: 'revoke', request_id: j.binding.requestId }, h)).toEqual({ status: 200, body: { ok: true } })
    for (let i = 0; i < 2; i++) {
      const again = await call('POST', grantBody(j.proposal), h)
      expect(again).toEqual({ status: 409, body: { ok: false, code: 'grant-final', error: 'original reconciliation, principal or receiver evidence unavailable; no permission issued', next: requestRecoveryRefusalNext('grant-final') } })
      expect(String(again.body.next)).not.toMatch(/grant again with the same proposal/)
    }
    expect(grantRefusalCode(Error('original request already has a recovery fence'))).toBe('grant-final')
    expect(grantRefusalCode(Error('original attempt already has local admission evidence; reconcile it first'))).toBe('grant-admitted')
    expect(grantRefusalCode(Error('original payload already has local admission evidence; reconcile it first'))).toBe('grant-admitted')
    expect(grantRefusalCode(Error('request recovery capacity reached; maintenance required'))).toBe('grant-capacity')
    expect(grantRefusalCode(Error('original recovery peer changed, is not linked, or is reached through a relay only'))).toBe('grant-unavailable')
    const admitted = await mount({ grant: async () => { throw Error('original attempt already has local admission evidence; reconcile it first') } })('POST', grantBody({}), h)
    expect(admitted).toMatchObject({ status: 409, body: { code: 'grant-admitted' } })
    for (const code of ['grant-final', 'grant-admitted', 'grant-capacity']) expect(requestRecoveryRefusalNext(code), code).not.toMatch(/grant again with the same proposal/)
    expect(existsSync(j.file)).toBe(true)
  })
})
