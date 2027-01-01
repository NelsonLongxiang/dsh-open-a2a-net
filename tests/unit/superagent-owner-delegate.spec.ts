// @vitest-environment node
/** The control API's user scope: an owner delegate stands in for the browser owner, and only a live one does. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, readOwnerDelegateAudit, readOwnerDelegateCaller, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { browserOwnerProof, configureOwnerDelegates, type BrowserOwnerConnection } from '../../src/superagent/host/owner-proof.ts'

let dir = ''
let store = ''
let audit = ''
const io = (now = () => new Date('2026-11-24T00:00:00Z')) => ({
  read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
  write: (p: string, t: string) => { writeFileSync(p, t, 'utf8') },
  random: () => ({ token: `dshod_${'x'.repeat(30)}${Math.random().toString(36).slice(2)}`, id: `id-${Math.random().toString(36).slice(2)}` }),
  now,
})
const req = (token?: string) => ({ method: 'POST', url: '/__dsh_a2a/superagent/decisions', headers: token === undefined ? {} : { [OWNER_DELEGATE_HEADER]: token } })
const refusingHost: BrowserOwnerConnection = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-delegate-'))
  store = join(dir, 'owner-delegates.json')
  audit = join(dir, 'owner-delegates-audit.jsonl')
  configureOwnerDelegates(new OwnerDelegates(store, audit, () => new Date('2026-11-25T00:00:00Z')))
})
afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

describe('owner delegate', () => {
  it('a live delegate passes where the browser login is absent, and the use is audited', () => {
    const { token, record } = issueOwnerDelegate(store, 'coordinator', 30, io())
    expect(browserOwnerProof(refusingHost, req(token))).toEqual({ ok: true })
    const line = JSON.parse(readFileSync(audit, 'utf8').trim()) as Record<string, unknown>
    expect(line).toMatchObject({ id: record.id, name: 'coordinator', method: 'POST', path: '/__dsh_a2a/superagent/decisions' })
  })

  it('one that a newer version allowed is refused here, and is still there when the host is brought up again', () => {
    const { token, record } = issueOwnerDelegate(store, 'from a newer one', 30, io(), ['session.read']), rows = (): Array<Record<string, unknown>> => (JSON.parse(readFileSync(store, 'utf8')) as { delegates: Array<Record<string, unknown>> }).delegates
    const newer = { ...rows()[0], scope: ['session.read', 'session.of-later'], since: 'a later version' }; writeFileSync(store, JSON.stringify({ delegates: [newer, { id: 'half a row', expiresAt: null, revokedAt: null }] }))
    expect(browserOwnerProof(refusingHost, req(token))).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    const other = issueOwnerDelegate(store, 'issued meanwhile', 30, io()).record; expect(rows()).toEqual([newer, other]); revokeOwnerDelegate(store, other.id, io()); expect(rows()).toEqual([newer, { ...other, revokedAt: expect.any(String) }])
    // It can be taken back here too, and stays taken back.
    expect(revokeOwnerDelegate(store, record.id, io())).toBe(true); expect(rows()[0]).toEqual({ ...newer, revokedAt: expect.any(String) })
  })

  it('is known to be over when it was taken back, ran out, or stands in the book no more; while the book cannot be read nobody knows', () => {
    const at = { now: new Date('2026-11-25T00:00:00Z') }, book = new OwnerDelegates(store, audit, () => at.now); expect(book.ended('x')).toBe(true)
    const [runs, out] = [issueOwnerDelegate(store, 'a', 30, io()).record, issueOwnerDelegate(store, 'b', 1, io()).record], ever = issueOwnerDelegate(store, 'c', 0, io()).record; expect([runs, out, ever].map(({ id }) => book.ended(id))).toEqual([false, true, false]); expect(book.ended('x')).toBe(true)
    at.now = new Date('2026-11-24T23:59:59Z'); expect(book.ended(out.id)).toBe(false); revokeOwnerDelegate(store, runs.id, io()); expect(book.ended(runs.id)).toBe(true); expect(book.ended(ever.id)).toBe(false)
    for (const bad of ['', '{ "delegates": [', '{}', '{ "delegates": 7 }']) { writeFileSync(store, bad); expect(book.ended(ever.id), bad).toBe(false) }
  })

  it('the store keeps no token, only its digest', () => {
    const { token } = issueOwnerDelegate(store, 'coordinator', 30, io())
    expect(readFileSync(store, 'utf8')).not.toContain(token)
  })

  it.each([
    ['unknown', () => 'dshod_not-issued-anywhere-xxxxxxxx'],
    ['revoked', () => { const { token, record } = issueOwnerDelegate(store, 'a', 30, io()); revokeOwnerDelegate(store, record.id, io()); return token }],
    ['expired', () => issueOwnerDelegate(store, 'a', 0.5, io()).token],
  ])('a %s token refuses and does not fall back to the browser login', (reason, make) => {
    const token = make()
    const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
    const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token))
    expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    expect((out as { error: string }).error).toContain(reason)
    expect(admit).not.toHaveBeenCalled()
  })

  it('the control route\'s own check ignores the delegate header (it never replaces the control key)', () => {
    const { token } = issueOwnerDelegate(store, 'coordinator', 30, io())
    expect(browserOwnerProof(refusingHost, req(token), { delegate: false })).toMatchObject({ ok: false, status: 401 })
  })

  it('no delegate book configured: a presented token refuses', () => {
    configureOwnerDelegates(undefined)
    expect(browserOwnerProof(refusingHost, req('dshod_whatever-xxxxxxxxxxxxxxxxxxxx'))).toMatchObject({ ok: false, code: 'owner-delegate' })
  })

  it('an audit that cannot be written refuses the use', () => {
    const { token } = issueOwnerDelegate(store, 'coordinator', 30, io())
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'missing-dir', 'audit.jsonl'), () => new Date('2026-11-25T00:00:00Z')))
    expect(browserOwnerProof(refusingHost, req(token))).toMatchObject({ ok: false, status: 503, code: 'owner-delegate' })
  })

  it('without the header the browser-owner proof is unchanged', () => {
    expect(browserOwnerProof(refusingHost, req())).toMatchObject({ ok: false, status: 401, code: 'owner-proof' })
  })

  it('#951 S3: records action, target seat, and sanitized caller header across immediate and deferred audit paths', () => {
    const { token, record } = issueOwnerDelegate(store, 'coach', 30, io())
    // Immediate audit derives route action + session query target + sanitized caller (e.g. user-serve instance).
    const immediateReq = {
      method: 'GET',
      url: '/__dsh_a2a/user/session?id=session-alpha-1&limit=10',
      headers: { [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: '  [user-serve:inst-1]\n' },
    }
    expect(browserOwnerProof(refusingHost, immediateReq)).toEqual({ ok: true })
    // Deferred audit preserves route-specific action/target while keeping header-derived caller.
    const deferredReq = {
      method: 'POST',
      url: '/__dsh_a2a/user/session/prompt',
      headers: { [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:inst-2' },
    }
    const proof = browserOwnerProof(refusingHost, deferredReq, { deferAudit: true })
    expect(proof.ok).toBe(true)
    if (proof.ok) expect(proof.commit({ action: 'prompt-steer', target: 'session-beta-2' })).toBe(true)
    // Oversized or array caller headers are omitted without failing authorization.
    expect(readOwnerDelegateCaller('x'.repeat(81))).toBeUndefined()
    expect(readOwnerDelegateCaller(['a', 'b'])).toBeUndefined()
    const oversizedReq = {
      method: 'POST',
      url: '/__dsh_a2a/superagent/decisions',
      headers: { [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'x'.repeat(81) },
    }
    expect(browserOwnerProof(refusingHost, oversizedReq)).toEqual({ ok: true })

    const lines = readOwnerDelegateAudit(audit)
    expect(lines).toHaveLength(3)
    // Newest-first order
    expect(lines[0]).toMatchObject({ id: record.id, name: 'coach', method: 'POST', path: '/__dsh_a2a/superagent/decisions', action: 'decision.decide' })
    expect(lines[0]!.caller).toBeUndefined()
    expect(lines[1]).toMatchObject({ id: record.id, name: 'coach', method: 'POST', path: '/__dsh_a2a/user/session/prompt', action: 'prompt-steer', target: 'session-beta-2', caller: 'user-serve:inst-2' })
    expect(lines[2]).toMatchObject({ id: record.id, name: 'coach', method: 'GET', path: '/__dsh_a2a/user/session', action: 'session.read', target: 'session-alpha-1', caller: 'user-serve:inst-1' })
  })

  it('#951 S3: readOwnerDelegateAudit filters by delegate id, honors limit, and skips malformed or missing files', () => {
    expect(readOwnerDelegateAudit(join(dir, 'absent.jsonl'))).toEqual([])
    const a = issueOwnerDelegate(store, 'alpha', 30, io())
    const b = issueOwnerDelegate(store, 'beta', 30, io())
    expect(browserOwnerProof(refusingHost, { method: 'GET', url: '/__dsh_a2a/superagent/members', headers: { [OWNER_DELEGATE_HEADER]: a.token, [OWNER_DELEGATE_CALLER_HEADER]: 'cli-a' } })).toEqual({ ok: true })
    expect(browserOwnerProof(refusingHost, { method: 'POST', url: '/__dsh_a2a/superagent/decisions', headers: { [OWNER_DELEGATE_HEADER]: b.token, [OWNER_DELEGATE_CALLER_HEADER]: 'cli-b' } })).toEqual({ ok: true })
    expect(browserOwnerProof(refusingHost, { method: 'GET', url: '/__dsh_a2a/superagent/teams', headers: { [OWNER_DELEGATE_HEADER]: a.token, [OWNER_DELEGATE_CALLER_HEADER]: 'cli-a-2' } })).toEqual({ ok: true })
    // Inject corrupt lines into the JSONL file — reader must skip them safely.
    writeFileSync(audit, `${readFileSync(audit, 'utf8')}not-json\n{"broken":true}\n`)

    const onlyA = readOwnerDelegateAudit(audit, { delegateId: a.record.id })
    expect(onlyA.map(r => r.caller)).toEqual(['cli-a-2', 'cli-a'])
    expect(readOwnerDelegateAudit(audit, { delegateId: a.record.id, limit: 1 }).map(r => r.caller)).toEqual(['cli-a-2'])
    const onlyB = readOwnerDelegateAudit(audit, { delegateId: b.record.id })
    expect(onlyB).toHaveLength(1)
    expect(onlyB[0]).toMatchObject({ id: b.record.id, action: 'decision.decide', caller: 'cli-b' })
  })
})
