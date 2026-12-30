import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { OWNER_SCOPE_ROUTES, validOwnerScope, ownerRouteAction, type OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { OwnerDelegates } from '../../src/superagent/host/owner-delegate.ts'
import { browserOwnerProof, configureOwnerDelegates, scopedOwnerControl } from '../../src/superagent/host/owner-proof.ts'

describe('desk.ask:<name> owner delegate scope isolation', () => {
  const token = (s: string) => ({ raw: s, sha256: createHash('sha256').update(s, 'utf8').digest('hex') })

  it('accepts a single desk.ask:<name> scope and rejects invalid or mixed desk scopes', () => {
    expect(validOwnerScope(['desk.ask:warehouse'])).toBe(true)
    expect(validOwnerScope(['desk.ask:ops-1'])).toBe(true)
    // One delegate may only govern one named desk, and never mix with other actions.
    expect(validOwnerScope(['desk.ask:a', 'desk.ask:b'])).toBe(false)
    expect(validOwnerScope(['desk.ask:warehouse', 'state.read'])).toBe(false)
    expect(validOwnerScope(['desk.ask:warehouse', 'session.list'])).toBe(false)
    expect(validOwnerScope(['desk.ask:'])).toBe(false)
    expect(validOwnerScope(['desk.ask:BadCase'])).toBe(false)
    expect(validOwnerScope(['desk.ask:a_b'])).toBe(false)
    expect(validOwnerScope(['desk.ask:' + 'a'.repeat(33)])).toBe(false)
  })

  it('drops delegates carrying invalid or unknown scopes on load (fail-closed, never widening to unscoped legacy)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-scope-drop-'))
    try {
      const badTok = token('bad-unknown-scope')
      const mixedTok = token('mixed-desk-scope')
      const store = join(dir, 'owner-delegates.json')
      const audit = join(dir, 'owner-delegates-audit.jsonl')
      writeFileSync(store, JSON.stringify({
        delegates: [
          { id: 'd-unk', name: 'future-scope', sha256: badTok.sha256, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, revokedAt: null, scope: ['future.action:foo'] },
          { id: 'd-mix', name: 'mixed', sha256: mixedTok.sha256, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, revokedAt: null, scope: ['desk.ask:alpha', 'state.read'] },
        ],
      }))
      const book = new OwnerDelegates(store, audit)
      expect(book.check(badTok.raw)).toMatchObject({ ok: false })
      expect(book.check(mixedTok.raw)).toMatchObject({ ok: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks desk.ask:<name> delegates from EVERY mapped owner route in OWNER_SCOPE_ROUTES plus unmapped control routes, and blocks non-desk delegates from desk routes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-scope-'))
    try {
      const deskTok = token('desk-token-alpha')
      const legacyTok = token('legacy-unscoped')
      const sessionTok = token('session-scoped')
      const store = join(dir, 'owner-delegates.json')
      const audit = join(dir, 'owner-delegates-audit.jsonl')
      writeFileSync(store, JSON.stringify({
        delegates: [
          { id: 'd-desk', name: 'warehouse-app', sha256: deskTok.sha256, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, revokedAt: null, scope: ['desk.ask:alpha'] },
          { id: 'd-legacy', name: 'legacy', sha256: legacyTok.sha256, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, revokedAt: null },
          { id: 'd-sess', name: 'sessions', sha256: sessionTok.sha256, createdAt: '2026-01-01T00:00:00Z', expiresAt: null, revokedAt: null, scope: ['state.read', 'session.list', 'session.read', 'session.prompt', 'session.owner-voice', 'session.files'] },
        ],
      }))
      configureOwnerDelegates(new OwnerDelegates(store, audit))

      // Derive EVERY mapped non-desk route directly from OWNER_SCOPE_ROUTES so any future route is automatically covered!
      expect(OWNER_SCOPE_ROUTES.size).toBeGreaterThanOrEqual(34)
      const mappedNonDeskRoutes = [...OWNER_SCOPE_ROUTES.keys()].map(entry => {
        const [method, url] = entry.split(' ')
        return { method: method!, url: url! }
      })
      const unmappedControlRoutes: Array<{ method: string; url: string }> = [
        { method: 'GET', url: '/__dsh_a2a/owner-delegates' },
        { method: 'POST', url: '/__dsh_a2a/owner-delegates' },
        { method: 'POST', url: '/__dsh_a2a/followups/resume' },
        { method: 'GET', url: '/__dsh_a2a/admin' },
      ]
      for (const r of [...mappedNonDeskRoutes, ...unmappedControlRoutes]) {
        const req = { method: r.method, url: r.url, headers: { 'x-dsh-owner-delegate': deskTok.raw } }
        expect(scopedOwnerControl(req), `scopedOwnerControl ${r.method} ${r.url}`).toBe(false)
        const proof = browserOwnerProof(undefined, req, { deferAudit: true })
        expect(proof.ok, `browserOwnerProof ${r.method} ${r.url}`).toBe(false)
        if (!proof.ok) expect(proof.status).toBe(403)
      }

      // Desk routes admit desk.ask:alpha at the outer gate, and refuse legacy (unscoped) + session.* tokens with 403!
      for (const r of [{ method: 'POST', url: '/__dsh_a2a/desk/ask' }, { method: 'GET', url: '/__dsh_a2a/desk/talk?desk=alpha&colleague=u1' }]) {
        const okReq = { method: r.method, url: r.url, headers: { 'x-dsh-owner-delegate': deskTok.raw } }
        expect(scopedOwnerControl(okReq), `desk token on ${r.method} ${r.url}`).toBe(true)
        const okProof = browserOwnerProof(undefined, okReq, { deferAudit: true })
        expect(okProof.ok).toBe(true)

        for (const badTok of [legacyTok.raw, sessionTok.raw]) {
          const badReq = { method: r.method, url: r.url, headers: { 'x-dsh-owner-delegate': badTok } }
          expect(scopedOwnerControl(badReq), `non-desk token on ${r.method} ${r.url}`).toBe(false)
          const badProof = browserOwnerProof(undefined, badReq, { deferAudit: true })
          expect(badProof.ok).toBe(false)
          if (!badProof.ok) expect(badProof.status).toBe(403)
        }
      }
      expect(ownerRouteAction({ method: 'GET', url: '/__dsh_a2a/state' }) as OwnerAction).toBe('state.read')
    } finally {
      configureOwnerDelegates(undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
