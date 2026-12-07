// @vitest-environment node
/**
 * #1213 (tests slice): the owner-proof refusals leave NO audit trace today. This pins that
 * current behaviour exit by exit, on both the browser-owner path and the owner-delegate path,
 * so the fix that adds a refusal audit line (the issue end state) has to flip these on
 * purpose. It changes no product code and does not close #1213.
 *
 * The property is read from disk, not from a mock: the audit file is the real
 * owner-delegates-audit.jsonl the OwnerDelegates book writes, and it must stay byte-identical
 * across every refusal.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserOwnerProof, configureOwnerDelegates, type BrowserOwnerConnection } from '../../src/superagent/host/owner-proof.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'

let dir = '', store = '', audit = ''
const io = (now = () => new Date('2026-11-24T00:00:00Z')) => ({
  read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
  write: (p: string, t: string) => { writeFileSync(p, t, 'utf8') },
  random: () => ({ token: `dshod_${'x'.repeat(30)}${Math.random().toString(36).slice(2)}`, id: `id-${Math.random().toString(36).slice(2)}` }),
  now,
})
const req = (token?: string, headers: Record<string, string> = {}) => ({ method: 'POST', url: '/__dsh_a2a/superagent/decisions', headers: { ...(token === undefined ? {} : { [OWNER_DELEGATE_HEADER]: token }), ...headers } })

/** The audit file as it stands: its bytes, or a marker when it does not exist yet. */
const auditState = (): string => existsSync(audit) ? readFileSync(audit, 'utf8') : '<absent>'

const refusingHost: BrowserOwnerConnection = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-proof-refusal-'))
  store = join(dir, 'owner-delegates.json')
  audit = join(dir, 'owner-delegates-audit.jsonl')
  configureOwnerDelegates(new OwnerDelegates(store, audit, () => new Date('2026-11-25T00:00:00Z')))
})
afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

describe('#1213 (current behaviour): a refused owner-proof attempt writes no audit line', () => {
  describe('browser-owner path', () => {
    it.each([401, 403] as const)('Host Connection rejection %s leaves no trace', status => {
      const before = auditState()
      const host: BrowserOwnerConnection = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: status }) }
      const out = browserOwnerProof(host, req())
      expect(out).toMatchObject({ ok: false, status, code: 'owner-proof' })
      expect(auditState()).toBe(before)
    })

    it('an admitted peer that is not the browser owner (403) leaves no trace', () => {
      const before = auditState()
      const host = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'api-owner', principal: { kind: 'owner' } } }) }
      expect(browserOwnerProof(host, req())).toMatchObject({ ok: false, status: 403, code: 'owner-proof' })
      expect(auditState()).toBe(before)
    })

    it('an unavailable Host Connection (503 fail-closed) leaves no trace', () => {
      const before = auditState()
      const host = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 500 }) }
      expect(browserOwnerProof(host, req())).toMatchObject({ ok: false, status: 503, code: 'owner-auth-unavailable' })
      expect(auditState()).toBe(before)
    })
  })

  describe('owner-delegate path', () => {
    it.each(['unknown', 'revoked', 'expired'] as const)('a %s token (403 owner-delegate) leaves no trace', reason => {
      const token = reason === 'unknown' ? 'dshod_not-issued-anywhere-xxxxxxxx'
        : reason === 'revoked' ? (() => { const t = issueOwnerDelegate(store, 'a', 30, io()); revokeOwnerDelegate(store, t.record.id, io()); return t.token })()
        : issueOwnerDelegate(store, 'a', 0.5, io()).token
      const before = auditState()
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
      expect(auditState()).toBe(before)
      expect(admit).not.toHaveBeenCalled()
    })

    it('a scoped token used outside its scope (403 owner-delegate-scope) leaves no trace', () => {
      // Scoped to team.read only; this route (POST /decisions) maps to decision.decide, so the scope rule refuses.
      const { token } = issueOwnerDelegate(store, 'a', 30, io(), ['team.read'])
      const before = auditState()
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      expect(auditState()).toBe(before)
      expect(admit).not.toHaveBeenCalled()
    })

    it('a malformed on-behalf-of header (400) leaves no trace', () => {
      const { token } = issueOwnerDelegate(store, 'a', 30, io())
      const before = auditState()
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }, req(token, { 'x-dsh-on-behalf-of': 'not-a-valid-shape' }))
      expect(out).toMatchObject({ ok: false, status: 400, code: 'on-behalf-of' })
      expect(auditState()).toBe(before)
    })
  })

  it('CONTROL: an accepted delegate use DOES write exactly one line (so the pins above are not vacuous)', () => {
    const { token, record } = issueOwnerDelegate(store, 'coordinator', 30, io())
    expect(browserOwnerProof(refusingHost, req(token))).toEqual({ ok: true })
    const lines = readFileSync(audit, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: record.id, name: 'coordinator' })
  })
})
