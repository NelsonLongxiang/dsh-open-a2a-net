/** #967: a consent record closes when its proposal can no longer be carried out, and only then. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StructuredConsentGate, type ConsentKind, type ConsentRecord, type ConsentStatus } from '../../src/superagent/host/consent-gate.ts'
import { deadProposal, type ProposalKeepers } from '../../src/superagent/host/consent-liveness.ts'

const HASH = 'a'.repeat(64)
const record = (kind: ConsentKind, proposalId: string, status: ConsentStatus = 'pending'): ConsentRecord => ({ kind, proposalId, contentHash: HASH, session: 's', status, registeredAt: '2026-12-08T00:00:00Z' })
const NONE: ProposalKeepers = { staffing: () => undefined, ruleChanges: () => undefined, issueDraftOpen: () => undefined }

const blueprints = (entries: Record<string, { state: string; agreed?: object }>): ProposalKeepers => ({ ...NONE, staffing: () => ({ get: (id: string) => entries[id] as never }) })
const rules = (...teams: Array<{ pending: Record<string, { id: string; scope: string; base: number }>; revisions: Record<string, number> }>): ProposalKeepers =>
  ({ ...NONE, ruleChanges: () => teams.map(team => ({ view: () => ({ pending: team.pending, revisions: team.revisions, last: {} }) as never, revision: (scope: string) => team.revisions[scope] ?? 0 })) })

describe('#967 deadProposal', () => {
  it('a keeper that is not there yet closes nothing', () => {
    for (const kind of ['blueprint', 'issue', 'router-rules', 'member-rules'] as const) expect(deadProposal(record(kind, 'x'), NONE), kind).toBeUndefined()
  })

  it('a blueprint is over once it left awaiting, is gone, or was agreed another way while its record still waited', () => {
    const keepers = blueprints({ open: { state: 'awaiting' }, withdrawn: { state: 'withdrawn' }, done: { state: 'done' }, refused: { state: 'refused' }, agreed: { state: 'awaiting', agreed: {} } })
    expect(deadProposal(record('blueprint', 'open'), keepers)).toBeUndefined()
    for (const id of ['withdrawn', 'done', 'refused']) expect(deadProposal(record('blueprint', id), keepers), id).toBe(`the blueprint is ${id}`)
    expect(deadProposal(record('blueprint', 'gone'), keepers)).toContain('no longer on record')
    expect(deadProposal(record('blueprint', 'agreed'), keepers)).toContain('agreed another way')
    // An approval the apply tool already used to agree it is not "another way".
    expect(deadProposal(record('blueprint', 'agreed', 'approved'), keepers)).toBeUndefined()
  })

  it('a rule proposal is over once it was replaced, or the rules moved under it, in whichever team holds it', () => {
    const keepers = rules(
      { pending: { dispatch: { id: 'stale', scope: 'dispatch', base: 1 } }, revisions: { dispatch: 2 } },
      { pending: { team: { id: 'current', scope: 'team', base: 3 } }, revisions: { team: 3 } },
    )
    expect(deadProposal(record('router-rules', 'current'), keepers)).toBeUndefined()
    expect(deadProposal(record('router-rules', 'stale'), keepers)).toContain('rules changed')
    expect(deadProposal(record('member-rules', 'replaced'), keepers)).toContain('replaced or is gone')
  })

  it('an issue draft is over only when its keeper says it is not open', () => {
    const keepers: ProposalKeepers = { ...NONE, issueDraftOpen: id => id === 'open' }
    expect(deadProposal(record('issue', 'open'), keepers)).toBeUndefined()
    expect(deadProposal(record('issue', 'filed'), keepers)).toContain('no longer open')
  })
})

describe('#967 StructuredConsentGate.closeDead', () => {
  it('closes only pending and approved records, says why, and keeps it across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh967-closes-'))
    try {
      const path = join(dir, 'consent.json')
      const gate = new StructuredConsentGate(() => new Date('2026-12-08T01:00:00Z'), path)
      const add = (id: string) => gate.register({ kind: 'blueprint', proposalId: id, contentHash: HASH, session: 's' })
      const decide = (id: string, decision: 'approve' | 'reject') => gate.decide({ kind: 'blueprint', proposalId: id, contentHash: HASH, decision, actor: { kind: 'owner-ui', by: 'owner' } })
      for (const id of ['pending', 'approved', 'rejected', 'executing', 'executed', 'uncertain', 'kept']) add(id)
      for (const id of ['approved', 'executing', 'executed', 'uncertain']) decide(id, 'approve')
      decide('rejected', 'reject')
      for (const id of ['executing', 'executed', 'uncertain']) gate.claim('blueprint', id, HASH)
      gate.complete('blueprint', 'executed')
      gate.markUncertain('blueprint', 'uncertain', 'n')
      expect(gate.closeDead(r => r.proposalId === 'kept' ? undefined : 'gone for a test')).toBe(2)
      const status = (g: StructuredConsentGate) => Object.fromEntries(g.list().map(r => [r.proposalId, r.status]))
      const want = { pending: 'cancelled', approved: 'cancelled', rejected: 'rejected', executing: 'executing', executed: 'executed', uncertain: 'uncertain', kept: 'pending' }
      expect(status(gate)).toEqual(want)
      expect(gate.get('blueprint', 'pending')).toMatchObject({ settledAt: '2026-12-08T01:00:00.000Z', outcomeNote: 'gone for a test' })
      expect(gate.closeDead(r => r.proposalId === 'kept' ? undefined : 'again')).toBe(0)
      // The restart turns the execution under way into uncertain, as before; the closed ones stay closed.
      expect(status(new StructuredConsentGate(undefined, path))).toEqual({ ...want, executing: 'uncertain' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
