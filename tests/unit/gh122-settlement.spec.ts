/**
 * #122 (#114 S4): who may settle a task. The pure judgement (every chain
 * role and refusal reason, including the #61 shape) and the ledger's use
 * of it: observe settles and records, enforce keeps the row owed, an echo
 * is judged as weak evidence, and the refusal ring and settledBy persist.
 */

import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildAuthorization, judgeSettlement, type Settler, type SettlementFacts } from '../../src/task-auth.ts'
import { SETTLEMENT_REFUSAL_CAP, TaskLedger, type SettlementJudge, type TaskRecord } from '../../src/task-ledger.ts'

const HOST = 'dsh-host-9c53bf95'
const TARGET = 'dsh/414d2b90'
const auth = buildAuthorization({ ok: true, via: 'cli-deposit', rule: 'cli-deposit', basis: [] }, {
  caller: 'review-seat/f62b3c7aa9f44276', proof: 'origin-claim', claim: { caller: 'review-seat/f62b3c7aa9f44276', origin: 'http://h:1' },
  ingress: 'wire', allowlistVersion: 'al1:0123456789abcdef', target: TARGET, receiptTarget: 'review-seat/f62b3c7aa9f44276', receivedAt: 1,
})
const inbound = { team: TARGET, peer: 'local:review-seat/f62b3c7aa9f44276', direction: 'inbound' as const, auth }
const outbound = { team: 'dsh/bbbbbbbb', peer: 'http://100.64.0.10:13080', direction: 'outbound' as const }
const facts = (extra: Partial<SettlementFacts> = {}): SettlementFacts => ({ hostLabel: HOST, membersOf: team => (team === 'dsh/canvas/ops' ? ['aaaa-1', 'dsh/aaaaaaaa', 'qa/11112222'] : undefined), ...extra })
const local = (caller: string): Settler => ({ caller, proof: 'in-process', ingress: 'local' })
const wire = (caller: string, proof: Settler['proof'] = 'origin-claim', claimOrigin?: string): Settler => ({ caller, proof, ingress: 'wire', ...(claimOrigin !== undefined ? { claimOrigin } : {}) })

describe('#122 judgeSettlement', () => {
  it('#272 forwarded canvases use selected peer receiver snapshot, never a local same-name canvas', () => {
    const row = { ...outbound, team: 'dsh/canvas/remote', forwarded: true as const, peerKey: 'peer-key', receiverMembers: ['dsh/11112222'] }
    const f = facts({ membersOf: () => ['dsh/99999999'] })
    expect(judgeSettlement(row, wire('dsh/11112222', 'origin-claim', row.peer), f)).toEqual({ ok: true, role: 'target-member' })
    expect(judgeSettlement(row, wire('dsh/99999999', 'origin-claim', row.peer), f)).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(row, wire('dsh/11112222', 'origin-claim', 'http://impostor'), f)).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement({ ...row, deliveredTo: 'dsh/33334444' }, wire('dsh/11112222', 'origin-claim', row.peer), f)).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement({ ...row, receiverMembers: undefined }, wire('dsh/99999999', 'origin-claim', row.peer), f)).toEqual({ ok: false, reason: 'settler-off-chain' })
  })
  it('#272 forwarded CLI admission and peer receivers survive restart and reject unrelated same-origin/local-canvas members', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'forward-auth-')), 'tasks.json')
    const team = 'dsh/canvas/remote', caller = 'review-seat/aabbccddeeff0011'
    const a = buildAuthorization({ ok: true, via: 'cli-deposit', rule: 'cli-deposit', basis: [] }, { caller, proof: 'cli-identity', claim: { caller, origin: 'http://home' }, ingress: 'wire', allowlistVersion: 'al1:0123456789abcdef', target: team, receiptTarget: caller, receivedAt: 1 })
    const l = new TaskLedger(path)
    l.track('forwarded-audit', team, 'http://peer', undefined, undefined, { kind: 'cli', id: caller }, { forwarded: true, auth: a, peerKey: 'peer-key', peerHost: 'peer-host', receiverMembers: ['dsh/11112222'] })
    const restored = new TaskLedger(path)
    expect(restored.find('forwarded-audit')).toMatchObject({ auth: a, receiverMembers: ['dsh/11112222'], forwarded: true })
    expect(Object.isFrozen(restored.find('forwarded-audit')!.receiverMembers)).toBe(true)
    const noKey = new TaskLedger('')
    noKey.track('no-peer-key', team, 'http://peer', undefined, undefined, { kind: 'cli', id: caller }, { forwarded: true, receiverMembers: ['dsh/11112222'] })
    expect(noKey.find('no-peer-key')!.receiverMembers).toBeUndefined()
    const malformed = new TaskLedger('')
    malformed.track('bad-receivers', team, 'http://peer', undefined, undefined, { kind: 'cli', id: caller }, { forwarded: true, peerKey: 'peer-key', receiverMembers: ['dsh/canvas/remote'] })
    expect(malformed.find('bad-receivers')!.receiverMembers).toBeUndefined()
    const f = facts({ membersOf: () => ['dsh/99999999'] })
    const j = (who: string): SettlementJudge => ({ enforce: true, settler: { caller: who, proof: 'origin-claim', ingress: 'wire' }, check: (row, echo) => judgeSettlement(row, wire(who, 'origin-claim', 'http://peer'), { ...f, echo }) })
    expect(restored.resolveFromMessage('[A2A receipt] task forwarded-audit done', j('dsh/99999999'))).toBeUndefined()
    expect(restored.resolveFromMessage('[A2A receipt] task forwarded-audit done', j('dsh/11112222'))).toBeDefined()
    const archive = new TaskLedger(path).archive()[0]!
    expect(archive).toMatchObject({ auth: a, receiverMembers: ['dsh/11112222'], settledBy: { chain_role: 'target-member' } })
    expect(restored.conservation().conserved).toBe(true)
  })

  it('legacy: an inbound row born before S2 is allowed and labelled', () => {
    expect(judgeSettlement({ ...inbound, auth: undefined }, wire('anyone'), facts())).toEqual({ ok: true, role: 'legacy' })
  })

  it('target: a LOCAL row\'s target settles in-process only; a REMOTE row\'s target needs a covering claim from the row\'s peer origin', () => {
    expect(judgeSettlement(inbound, local(TARGET), facts())).toEqual({ ok: true, role: 'target' })
    // Review of PR #140 P1-1: a self-signed zone card naming the local target over the wire is off-chain.
    expect(judgeSettlement(inbound, wire(TARGET, 'origin-claim', 'http://impostor:1'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(outbound, wire('dsh/bbbbbbbb', 'origin-claim', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: true, role: 'target' })
    // Review of PR #140 P1-3: the right name from another origin is not the peer.
    expect(judgeSettlement(outbound, wire('dsh/bbbbbbbb', 'origin-claim', 'http://impostor:1'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(outbound, wire('dsh/bbbbbbbb', 'origin-claim'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(outbound, wire('dsh/bbbbbbbb', 'legacy-window'), facts())).toEqual({ ok: false, reason: 'settler-unverified' })
    expect(judgeSettlement(outbound, wire('dsh/bbbbbbbb', 'claim-mismatch', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: false, reason: 'settler-unverified' })
    expect(judgeSettlement(outbound, local('dsh/bbbbbbbb'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    const localRow = { ...outbound, peer: 'local' }
    expect(judgeSettlement(localRow, local('dsh/bbbbbbbb'), facts())).toEqual({ ok: true, role: 'target' })
    expect(judgeSettlement(localRow, wire('dsh/bbbbbbbb', 'origin-claim', 'http://x'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
  })

  it('target-member: a current member of the canvas team, under the same where-it-lives rule', () => {
    const row = { ...outbound, team: 'dsh/canvas/ops' }
    expect(judgeSettlement(row, wire('qa/11112222', 'origin-claim', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: true, role: 'target-member' })
    expect(judgeSettlement(row, wire('dsh/aaaaaaaa', 'origin-claim', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: true, role: 'target-member' })
    expect(judgeSettlement(row, wire('dsh/aaaaaaaa', 'origin-claim', 'http://impostor:1'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(row, wire('dsh/zzzzzzzz', 'origin-claim', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
  })

  it('review of PR #140 P2-1: an auto-receipt for a bare zone team names one of that zone\'s faces', () => {
    expect(judgeSettlement({ ...inbound, auth: { ...auth, target: 'dsh' } }, local(HOST), facts({ onBehalfOf: 'dsh/01234567' }))).toEqual({ ok: true, role: 'host-face' })
    expect(judgeSettlement({ ...outbound, team: 'cargo' }, wire('cargo-host', 'claim-mismatch', 'http://100.64.0.10:13080'), facts({ onBehalfOf: 'cargo/89abcdef' }))).toEqual({ ok: true, role: 'host-face' })
    expect(judgeSettlement({ ...outbound, team: 'cargo' }, wire('cargo-host', 'claim-mismatch', 'http://100.64.0.10:13080'), facts({ onBehalfOf: 'cargox/89abcdef' }))).toEqual({ ok: false, reason: 'on-behalf-mismatch' })
  })

  it('host-face: the target\'s host on its behalf — locally by this host\'s label, across hosts by a claim from the row\'s peer origin', () => {
    expect(judgeSettlement(inbound, local(HOST), facts({ onBehalfOf: TARGET }))).toEqual({ ok: true, role: 'host-face' })
    expect(judgeSettlement(inbound, local(HOST), facts({ onBehalfOf: 'dsh/zzzzzzzz' }))).toEqual({ ok: false, reason: 'on-behalf-mismatch' })
    expect(judgeSettlement(outbound, wire('dsh-host-b', 'claim-mismatch', 'http://100.64.0.10:13080'), facts({ onBehalfOf: 'dsh/bbbbbbbb' }))).toEqual({ ok: true, role: 'host-face' })
    expect(judgeSettlement(outbound, wire('dsh-host-b', 'claim-mismatch', 'http://elsewhere:1'), facts({ onBehalfOf: 'dsh/bbbbbbbb' }))).toEqual({ ok: false, reason: 'settler-off-chain' })
    // Round 2 N1: a session face on the peer host is not its host face, whatever onBehalfOf it writes.
    expect(judgeSettlement(outbound, wire('dsh/cccccccc', 'origin-claim', 'http://100.64.0.10:13080'), facts({ onBehalfOf: 'dsh/bbbbbbbb' }))).toEqual({ ok: false, reason: 'settler-off-chain' })
  })

  it('compat: an older host\'s auto-receipt (no onBehalfOf) with a claim from the row\'s peer origin', () => {
    expect(judgeSettlement(outbound, wire('dsh-host-b', 'claim-mismatch', 'http://100.64.0.10:13080'), facts())).toEqual({ ok: true, role: 'compat' })
  })

  it('#61 shape: the target host\'s own label settling WITHOUT onBehalfOf, or anyone else, is off-chain; an echo is echo-off-chain', () => {
    expect(judgeSettlement(inbound, local(HOST), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(inbound, wire('dsh/99999999'), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(inbound, wire('dsh/99999999'), facts({ echo: true }))).toEqual({ ok: false, reason: 'echo-off-chain' })
  })
})

describe('#122 the ledger under a judge', () => {
  const judgeOf = (enforce: boolean, ok: boolean): SettlementJudge => ({
    enforce,
    settler: { caller: 'dsh/99999999', proof: 'origin-claim', ingress: 'wire' },
    check: (_row: TaskRecord) => (ok ? { ok: true, role: 'target' } : { ok: false, reason: 'settler-off-chain' }),
  })

  it('observe: an off-chain receipt still settles, labelled off-chain, and is recorded as would-refuse', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-o', 'dsh/bbbbbbbb', 'local')
    expect(ledger.resolveFromMessage('[A2A receipt] task direct-o done', judgeOf(false, false))).toBeDefined()
    expect(ledger.archive()[0]).toMatchObject({ taskId: 'direct-o', settledBy: { caller: 'dsh/99999999', chain_role: 'off-chain' } })
    expect(ledger.settlementRefusals()[0]).toMatchObject({ taskId: 'direct-o', reason: 'settler-off-chain', enforced: false, head: '[A2A receipt] task direct-o done' })
  })

  it('enforce: an off-chain receipt leaves the row owed and is recorded as refused; an on-chain one settles with its role', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-e', 'dsh/bbbbbbbb', 'local')
    expect(ledger.resolveFromMessage('[A2A receipt] task direct-e done', judgeOf(true, false))).toBeUndefined()
    expect(ledger.find('direct-e')?.status).toBe('pending')
    expect(ledger.settlementRefusals()[0]).toMatchObject({ taskId: 'direct-e', enforced: true })
    expect(ledger.resolveFromMessage('[A2A receipt] task direct-e done', judgeOf(true, true))).toBeDefined()
    expect(ledger.archive()[0]?.settledBy).toEqual({ caller: 'dsh/99999999', chain_role: 'target' })
  })

  it('an echo is judged too; under enforce an off-chain echo settles nothing', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-x', 'dsh/bbbbbbbb', 'local')
    expect(ledger.resolveEcho('about task direct-x: all good', judgeOf(true, false))).toEqual([])
    expect(ledger.find('direct-x')).toBeDefined()
    expect(ledger.resolveEcho('about task direct-x: all good', judgeOf(false, false))).toEqual(['direct-x'])
    expect(ledger.archive()[0]?.settledBy?.chain_role).toBe('off-chain')
  })

  it('no judge: settles exactly as before (no settledBy, no ring entry)', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-n', 'dsh/bbbbbbbb', 'local')
    ledger.resolveFromMessage('[A2A receipt] task direct-n done')
    expect(ledger.archive()[0]).not.toHaveProperty('settledBy')
    expect(ledger.settlementRefusals()).toEqual([])
  })

  it('review of PR #140 P2-3: a late off-chain receipt under enforce marks lateness only — the settled summary and outcome stay', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-l', 'dsh/bbbbbbbb', 'local')
    ledger.resolveFromMessage('[A2A receipt] task direct-l genuine answer', judgeOf(true, true))
    const before = ledger.archive()[0]!
    expect(ledger.resolveFromMessage('[A2A receipt] task direct-l forged rewrite\n{"outcome":"failed"}', judgeOf(true, false))).toBeUndefined()
    const after = ledger.archive()[0]!
    expect(after.summary).toBe(before.summary)
    expect(after.outcome).toBe(before.outcome)
    expect(after.settledBy).toEqual(before.settledBy)
    expect(after.lateReceiptAt).toBeDefined()
    expect(ledger.settlementRefusals()[0]).toMatchObject({ taskId: 'direct-l', enforced: true })
  })

  it('review of PR #140 P2-4: repeats fold into one entry with a count, so one row\'s flood cannot push other evidence out', () => {
    const ledger = new TaskLedger('')
    ledger.track('direct-keep', 'dsh/bbbbbbbb', 'local')
    ledger.resolveFromMessage('[A2A receipt] task direct-keep x', judgeOf(true, false))
    ledger.track('direct-flood', 'dsh/bbbbbbbb', 'local')
    for (let i = 0; i < SETTLEMENT_REFUSAL_CAP * 2; i += 1) ledger.resolveFromMessage('[A2A receipt] task direct-flood x', judgeOf(true, false))
    const ring = ledger.settlementRefusals()
    expect(ring).toHaveLength(2)
    expect(ring[0]).toMatchObject({ taskId: 'direct-flood', count: SETTLEMENT_REFUSAL_CAP * 2 })
    expect(ring[1]).toMatchObject({ taskId: 'direct-keep', count: 1 })
    expect(ledger.settlementRefusalsTotal()).toBe(SETTLEMENT_REFUSAL_CAP * 2 + 1)
  })

  it('review of PR #140 P3: an oversized caller is cut on write and an oversized one refused on restore', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-a2a-s4cap-')), 'a2a', 'tasks.json')
    const ledger = new TaskLedger(path)
    ledger.track('direct-c', 'dsh/bbbbbbbb', 'local')
    const big: SettlementJudge = { ...judgeOf(false, false), settler: { caller: 'x'.repeat(5000), proof: 'none', ingress: 'wire' } }
    ledger.resolveFromMessage('[A2A receipt] task direct-c x', big)
    expect(ledger.settlementRefusals()[0]?.settler.caller).toHaveLength(256)
    expect(ledger.archive()[0]?.settledBy?.caller).toHaveLength(256)
    const again = new TaskLedger(path)
    expect(again.archive()[0]?.settledBy?.caller).toHaveLength(256)
    expect(again.settlementRefusals()).toHaveLength(1)
  })

  it('the ring is bounded, and it and settledBy survive a restart; a malformed entry is dropped', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-a2a-s4-')), 'a2a', 'tasks.json')
    const ledger = new TaskLedger(path)
    for (let i = 0; i < SETTLEMENT_REFUSAL_CAP + 5; i += 1) {
      ledger.track(`direct-${String(i)}`, 'dsh/bbbbbbbb', 'local')
      ledger.resolveFromMessage(`[A2A receipt] task direct-${String(i)} done`, judgeOf(false, false))
    }
    expect(ledger.settlementRefusals()).toHaveLength(SETTLEMENT_REFUSAL_CAP)
    const again = new TaskLedger(path)
    expect(again.settlementRefusals()).toEqual(ledger.settlementRefusals())
    expect(again.archive()[0]?.settledBy).toEqual({ caller: 'dsh/99999999', chain_role: 'off-chain' })
    // Filling the ring repeatedly persists the ledger, then the restart reads it back from disk.
    // Allow 4× the default budget for this persistence-heavy fixture on a loaded host.
  }, 20_000)
})
