// @vitest-environment node
/**
 * #1213 (tests slice): the owner-proof refusals leave NO audit trace today, on the browser-owner
 * path and on the owner-delegate path. This pins that current behaviour exit by exit so the fix
 * that adds a refusal audit line has to flip these on purpose.
 *
 * SCOPE. Two groups, because the agreed fix (#1213 claim comment) does not treat every refusal
 * alike:
 *   - WILL_BE_AUDITED: auth/authz refusals the fix will record. When the fix lands, these must be
 *     inverted deliberately.
 *   - NEVER_AUDITED: 400 on-behalf-of and 503 unavailable are not auth/authz refusals; the fix
 *     records nothing for them. These must keep passing after the fix.
 *
 * NOT COVERED, deliberately: the controlRoute refusals (rejectControl 401/403 and the control
 * route scope 403) live in src/index.ts closures and need a host-level harness, which this
 * tests-only slice does not stand up. They are the #1213 fix slice's to cover.
 *
 * HOW THE TRACE IS READ. The whole test directory is snapshotted (every file, name + bytes), not
 * just owner-delegates-audit.jsonl: the fix writes its refusals to a SEPARATE file
 * (owner-refusals-audit.jsonl), so watching only the delegates file would stay green through the
 * very change this pins. A refusal must leave the directory byte-identical.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
const req = (token?: string, headers: Record<string, string> = {}, url = '/__dsh_a2a/superagent/decisions') => ({
  method: 'POST',
  url,
  headers: { ...(token === undefined ? {} : { [OWNER_DELEGATE_HEADER]: token }), ...headers },
})

/**
 * Every file in the test directory with its exact bytes. Watching the directory (not one file)
 * is what makes a refusal audit written to a NEW file visible here.
 */
const traceState = (): string => readdirSync(dir)
  .sort()
  .map(name => name + ':' + (() => { try { return readFileSync(join(dir, name), 'utf8') } catch { return '<unreadable>' } })())
  .join('\n')

const refusingHost: BrowserOwnerConnection = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }
const ownerHost = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-proof-refusal-'))
  store = join(dir, 'owner-delegates.json')
  audit = join(dir, 'owner-delegates-audit.jsonl')
  configureOwnerDelegates(new OwnerDelegates(store, audit, () => new Date('2026-11-25T00:00:00Z')))
})
afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

describe('#1213: the refusals that the fix WILL audit leave no trace today', () => {
  describe('browser-owner path', () => {
    it.each([401, 403] as const)('Host Connection rejection %s leaves the directory untouched', status => {
      const before = traceState()
      const host: BrowserOwnerConnection = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: status }) }
      const out = browserOwnerProof(host, req())
      expect(out).toMatchObject({ ok: false, status, code: 'owner-proof' })
      expect(traceState()).toBe(before)
    })

    it('an admitted peer that is not the browser owner (403) leaves the directory untouched', () => {
      const before = traceState()
      const host = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'api-owner', principal: { kind: 'owner' } } }) }
      expect(browserOwnerProof(host, req())).toMatchObject({ ok: false, status: 403, code: 'owner-proof' })
      expect(traceState()).toBe(before)
    })
  })

  describe('owner-delegate path', () => {
    it.each(['unknown', 'revoked', 'expired'] as const)('a %s token (403 owner-delegate) leaves the directory untouched', reason => {
      const token = reason === 'unknown' ? 'dshod_not-issued-anywhere-xxxxxxxx'
        : reason === 'revoked' ? (() => { const t = issueOwnerDelegate(store, 'a', 30, io()); revokeOwnerDelegate(store, t.record.id, io()); return t.token })()
        : issueOwnerDelegate(store, 'a', 0.5, io()).token
      const before = traceState()
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate' })
      expect(traceState()).toBe(before)
      expect(admit).not.toHaveBeenCalled()
    })

    it('a scoped token used outside its scope (403 owner-delegate-scope) leaves the directory untouched', () => {
      const { token } = issueOwnerDelegate(store, 'a', 30, io(), ['team.read'])
      const before = traceState()
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      expect(traceState()).toBe(before)
      expect(admit).not.toHaveBeenCalled()
    })

    it('the deliverable.score rule (403 owner-delegate-scope) leaves the directory untouched', () => {
      // Its own exit (owner-proof.ts L159): scoring is the owner's judgement and is never inherited,
      // so an unscoped legacy token is refused here even though every other action would pass.
      const { token } = issueOwnerDelegate(store, 'a', 30, io())   // unscoped: the legacy shape
      const before = traceState()
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }))
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit }, req(token, {}, '/__dsh_a2a/superagent/deliverables'))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      expect(traceState()).toBe(before)
      expect(admit).not.toHaveBeenCalled()
    })

    it('the deliverable.score action also refuses a token scoped to something else', () => {
      const { token } = issueOwnerDelegate(store, 'a', 30, io(), ['team.read'])
      const before = traceState()
      const out = browserOwnerProof({ browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }, req(token, {}, '/__dsh_a2a/superagent/deliverables'))
      expect(out).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      expect(traceState()).toBe(before)
    })
  })
})

describe('#1213: the refusals the fix will NOT audit also leave no trace (and must keep doing so)', () => {
  it('a malformed on-behalf-of header (400) is not an auth/authz refusal and leaves no trace', () => {
    const { token } = issueOwnerDelegate(store, 'a', 30, io())
    const before = traceState()
    const out = browserOwnerProof(ownerHost, req(token, { 'x-dsh-on-behalf-of': 'not-a-valid-shape' }))
    expect(out).toMatchObject({ ok: false, status: 400, code: 'on-behalf-of' })
    expect(traceState()).toBe(before)
  })

  it('an unavailable Host Connection (503 fail-closed) leaves no trace', () => {
    const before = traceState()
    const host = { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 500 }) }
    expect(browserOwnerProof(host, req())).toMatchObject({ ok: false, status: 503, code: 'owner-auth-unavailable' })
    expect(traceState()).toBe(before)
  })
})

describe('#1213: the trace is observed from disk, not assumed', () => {
  it('CONTROL: an accepted delegate use DOES write a line (so the pins above are not vacuous)', () => {
    const { token, record } = issueOwnerDelegate(store, 'coordinator', 30, io())
    expect(browserOwnerProof(refusingHost, req(token))).toEqual({ ok: true })
    const lines = readFileSync(audit, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: record.id, name: 'coordinator' })
  })

  it('CONTROL: a new file appearing in the directory IS visible to traceState', () => {
    // Guards the guard: if traceState only watched owner-delegates-audit.jsonl, this would fail and
    // so would every "leaves the directory untouched" pin above.
    const before = traceState()
    writeFileSync(join(dir, 'owner-refusals-audit.jsonl'), '{"status":403}' + String.fromCharCode(10), 'utf8')
    expect(traceState()).not.toBe(before)
    expect(traceState()).toContain('owner-refusals-audit.jsonl')
  })
})
