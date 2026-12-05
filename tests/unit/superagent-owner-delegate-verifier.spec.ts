// @vitest-environment node
/** #951 S6: the a2aOwnerDelegate service a plugin's own read-only route (dsh-prompt-templates /lessons/summary, #95) calls. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { createOwnerDelegateVerifier, type OwnerDelegateVerdict } from '../../src/superagent/host/owner-delegate-verifier.ts'
import { ON_BEHALF_OF_HEADER, validOwnerScope } from '../../src/superagent/host/owner-delegate-scope.ts'

const SEAT = 'session-abc123'
const URL_OF = `/plugins/dsh-prompt-templates/lessons/summary?session_id=${SEAT}`
const NOW = new Date('2026-12-05T00:00:00Z')
let dir = ''
let store = ''
let audit = ''
const io = () => ({
  read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
  write: (p: string, t: string) => { writeFileSync(p, t, 'utf8') },
  random: () => ({ token: `dshod_${'y'.repeat(30)}${Math.random().toString(36).slice(2)}`, id: `id-${Math.random().toString(36).slice(2)}` }),
  now: () => NOW,
})
const req = (headers: Record<string, string> = {}) => ({ method: 'GET', url: URL_OF, headers })
const ask = (headers: Record<string, string> = {}, sessionId = SEAT) =>
  createOwnerDelegateVerifier(new OwnerDelegates(store, audit, () => NOW)).verify(req(headers), { action: 'lesson.read', sessionId })
const auditLines = (): Record<string, unknown>[] => { try { return readFileSync(audit, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>) } catch { return [] } }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-verifier-'))
  store = join(dir, 'owner-delegates.json')
  audit = join(dir, 'owner-delegates-audit.jsonl')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('a2aOwnerDelegate verifier (#951 S6)', () => {
  it('lesson.read is a scope an owner can issue', () => {
    expect(validOwnerScope(['lesson.read'])).toBe(true)
    expect(validOwnerScope(['lesson.write'])).toBe(false)
  })

  it('a live unscoped (legacy) delegate passes, and the read is audited with action, seat, caller and attribution', () => {
    const { token, record } = issueOwnerDelegate(store, 'coach', 30, io())
    const out = ask({ [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:ab12', [ON_BEHALF_OF_HEADER]: JSON.stringify({ id: 'u1', name: 'Coach' }) })
    expect(out).toEqual({ ok: true, delegate: { id: record.id, name: 'coach' } })
    expect(auditLines()).toEqual([{ at: NOW.toISOString(), id: record.id, name: 'coach', method: 'GET', path: '/plugins/dsh-prompt-templates/lessons/summary',
      action: 'lesson.read', target: SEAT, caller: 'user-serve:ab12', onBehalfOf: { id: 'u1', name: 'Coach' } }])
  })

  it('a delegate scoped to lesson.read passes; one scoped to other actions is refused and leaves no audit line', () => {
    const ok = issueOwnerDelegate(store, 'reader', 30, io(), ['lesson.read'])
    expect(ask({ [OWNER_DELEGATE_HEADER]: ok.token })).toMatchObject({ ok: true })
    const other = issueOwnerDelegate(store, 'sessions-only', 30, io(), ['session.read', 'team.read'])
    const before = auditLines().length
    expect(ask({ [OWNER_DELEGATE_HEADER]: other.token })).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
    expect(auditLines()).toHaveLength(before)
  })

  it.each([
    ['unknown', () => 'dshod_not-issued-anywhere-xxxxxxxx'],
    ['revoked', () => { const { token, record } = issueOwnerDelegate(store, 'a', 30, io()); revokeOwnerDelegate(store, record.id, io()); return token }],
    ['expired', () => issueOwnerDelegate(store, 'a', 0.5, { ...io(), now: () => new Date('2026-11-01T00:00:00Z') }).token],
  ])('a %s token is refused with 403 and writes no audit line', (reason, make) => {
    const token = make()
    const out = ask({ [OWNER_DELEGATE_HEADER]: token })
    expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    expect((out as { error: string }).error).toContain(reason)
    expect(auditLines()).toEqual([])
  })

  it('no header, an empty header, and a repeated header are refused', () => {
    issueOwnerDelegate(store, 'coach', 30, io())
    expect(ask({})).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    expect(ask({ [OWNER_DELEGATE_HEADER]: '' })).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
    const repeated = createOwnerDelegateVerifier(new OwnerDelegates(store, audit, () => NOW))
      .verify({ method: 'GET', url: URL_OF, headers: { [OWNER_DELEGATE_HEADER]: ['a', 'b'] } }, { action: 'lesson.read', sessionId: SEAT })
    expect(repeated).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
  })

  it('a store that cannot be read answers 503 unavailable, not 403', () => {
    mkdirSync(store) // a directory where the store file belongs: readFileSync fails with EISDIR
    expect(ask({ [OWNER_DELEGATE_HEADER]: 'dshod_anything-at-all-xxxxxxxxxxxx' })).toMatchObject({ ok: false, status: 503, code: 'owner-delegate-unavailable' })
  })

  it('an audit line that cannot be written refuses the read (503)', () => {
    const { token } = issueOwnerDelegate(store, 'coach', 30, io())
    mkdirSync(audit) // appendFileSync onto a directory fails
    expect(ask({ [OWNER_DELEGATE_HEADER]: token })).toMatchObject({ ok: false, status: 503, code: 'owner-delegate-unavailable' })
  })

  it('a malformed attribution header is a 400 and writes no audit line', () => {
    const { token } = issueOwnerDelegate(store, 'coach', 30, io())
    expect(ask({ [OWNER_DELEGATE_HEADER]: token, [ON_BEHALF_OF_HEADER]: '{"id":1}' })).toMatchObject({ ok: false, status: 400, code: 'on-behalf-of' })
    expect(auditLines()).toEqual([])
  })

  it('only lesson.read is served here, and an empty seat is refused before any audit', () => {
    const { token } = issueOwnerDelegate(store, 'coach', 30, io())
    const verifier = createOwnerDelegateVerifier(new OwnerDelegates(store, audit, () => NOW))
    expect(verifier.verify(req({ [OWNER_DELEGATE_HEADER]: token }), { action: 'deliverable.score', sessionId: SEAT })).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
    expect(ask({ [OWNER_DELEGATE_HEADER]: token }, '')).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
    expect(auditLines()).toEqual([])
  })

  it('a seat id that is not a session id is still audited, without a target field', () => {
    const { token } = issueOwnerDelegate(store, 'coach', 30, io())
    expect(ask({ [OWNER_DELEGATE_HEADER]: token }, 'not a session id')).toMatchObject({ ok: true })
    expect(auditLines()[0]).toMatchObject({ action: 'lesson.read' })
    expect(auditLines()[0]).not.toHaveProperty('target')
  })

  it('every refusal stays inside the statuses and codes the plugin accepts, and never carries the token', () => {
    const { token, record } = issueOwnerDelegate(store, 'coach', 30, io(), ['team.read'])
    revokeOwnerDelegate(store, record.id, io())
    const verdicts: OwnerDelegateVerdict[] = [ask({ [OWNER_DELEGATE_HEADER]: token }), ask({}), ask({ [OWNER_DELEGATE_HEADER]: token, [ON_BEHALF_OF_HEADER]: 'x' })]
    for (const v of verdicts) {
      expect(v.ok).toBe(false)
      if (v.ok) continue
      expect([400, 401, 403, 503]).toContain(v.status)
      expect(['owner-delegate', 'owner-delegate-scope', 'owner-delegate-unavailable', 'on-behalf-of']).toContain(v.code)
      expect(v.error).not.toContain(token)
    }
  })
})
