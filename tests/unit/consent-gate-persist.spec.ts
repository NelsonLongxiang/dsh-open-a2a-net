import { mkdtempSync } from '../temp-dirs.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StructuredConsentGate } from '../../src/superagent/host/consent-gate.ts'

const H = 'a'.repeat(64), H2 = 'b'.repeat(64)
const reg = { kind: 'blueprint' as const, proposalId: 'bp-1', contentHash: H, session: 's' }
const owner = { kind: 'owner-ui' as const, by: 'owner' }
const file = () => join(mkdtempSync(join(tmpdir(), 'consent-gate-')), 'consent.json')

describe('#967 S1 review: consent records survive a restart', () => {
  it('a pending and an approved record come back after a new gate reads the same file', () => {
    const path = file()
    const a = new StructuredConsentGate(undefined, path)
    a.register(reg)
    a.register({ ...reg, proposalId: 'bp-2' })
    expect(a.decide({ kind: 'blueprint', proposalId: 'bp-2', contentHash: H, decision: 'approve', actor: owner }).ok).toBe(true)
    const b = new StructuredConsentGate(undefined, path)
    expect(b.loadError).toBeUndefined()
    expect(b.get('blueprint', 'bp-1')).toMatchObject({ status: 'pending' })
    expect(b.claim('blueprint', 'bp-2', H)).toMatchObject({ ok: true })
  })
  it('a record that was executing comes back uncertain and is never claimed again', () => {
    const path = file()
    const a = new StructuredConsentGate(undefined, path)
    a.register(reg)
    a.decide({ kind: 'blueprint', proposalId: 'bp-1', contentHash: H, decision: 'approve', actor: owner })
    expect(a.claim('blueprint', 'bp-1', H).ok).toBe(true)
    const b = new StructuredConsentGate(undefined, path)
    expect(b.get('blueprint', 'bp-1')).toMatchObject({ status: 'uncertain' })
    expect(b.claim('blueprint', 'bp-1', H)).toMatchObject({ ok: false })
  })
  it('a consumed record stays gone after a restart', () => {
    const path = file()
    const a = new StructuredConsentGate(undefined, path)
    a.register(reg)
    a.consume('blueprint', 'bp-1')
    expect(new StructuredConsentGate(undefined, path).get('blueprint', 'bp-1')).toBeUndefined()
  })
  it('an unreadable file is reported, left as it is, and the gate runs in memory', () => {
    const path = file()
    writeFileSync(path, '{not json')
    const g = new StructuredConsentGate(undefined, path)
    expect(g.loadError).toBeDefined()
    g.register(reg)
    expect(readFileSync(path, 'utf8')).toBe('{not json')
  })
  it('ensurePending registers a missing record but never replaces an existing one', () => {
    const g = new StructuredConsentGate()
    expect(g.ensurePending(reg)).toMatchObject({ status: 'pending', contentHash: H })
    g.decide({ kind: 'blueprint', proposalId: 'bp-1', contentHash: H, decision: 'approve', actor: owner })
    expect(g.ensurePending({ ...reg, contentHash: H2 })).toMatchObject({ status: 'approved', contentHash: H })
    // A changed content still invalidates the earlier approval at claim time.
    expect(g.claim('blueprint', 'bp-1', H2)).toMatchObject({ ok: false, code: 'content-changed' })
  })
})
