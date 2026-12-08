// @vitest-environment node
/** #903 P0 card: who may have one, what it says, and that its one execution is taken once and never replayed. */
import { mkdtempSync } from '../temp-dirs.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BLUEPRINT_APPROVE, BLUEPRINT_DECLINE, BlueprintCardLedger, BlueprintCards, cardEligibility, cardText, type BlueprintCardDeps, type EligibilityInput } from '../../src/superagent/host/blueprint-card.ts'

const HASH = 'a'.repeat(64)
const entry = (over: Record<string, unknown> = {}) => ({ id: 'bp-1111', state: 'awaiting', source: 'owner-local', by: { session: 'session-b' }, summary: 'create the ops team', hash: HASH, at: '2026-12-06T10:00:00.000Z', ops: [{ op: 'team.create', params: {} }], cards: {}, steps: [], bases: { 'primary|team': 3 }, ...over }) as never
const review = (over: Record<string, unknown> = {}) => ({ blueprint: 'bp-1111', sha256: HASH, verdict: 'pass', notes: 'checked the diff', reviewer: { id: 'del-2', name: 'Reviewer' }, at: '2026-12-06T11:00:00.000Z', ...over }) as never
const thread = (id: string | null = 'del-1') => ({ id: 'br-1', builder: 'session-b', scene: 's', requester: { id, name: id === null ? 'browser-owner' : 'Orchestrator' }, createdAt: 't', updatedAt: 't', messages: [] }) as never
const valid = { valid: true, expired: false, staleRules: [], reasons: [] }
const input = (over: Partial<EligibilityInput> = {}): EligibilityInput => ({ entry: entry(), review: review(), thread: thread(), validity: valid, ...over })
const ledgerPath = () => join(mkdtempSync(join(tmpdir(), 'bp-card-')), 'blueprint-cards.json')

describe('cardEligibility', () => {
  it('a delegate-requested, awaiting, pass-reviewed, valid blueprint may have a card, and the requester is named', () => {
    expect(cardEligibility(input())).toEqual({ ok: true, requester: { id: 'del-1', name: 'Orchestrator' } })
  })
  it.each([
    ['no such blueprint', { entry: undefined }, 'no-blueprint'],
    ['not awaiting any more', { entry: entry({ state: 'done' }) }, 'not-awaiting'],
    ['no request thread bound to it (drafted in the session)', { thread: undefined }, 'no-delegate-request'],
    ['a request the browser owner made themselves: nobody to tell requester and approver apart', { thread: thread(null) }, 'no-delegate-request'],
    ['no review at all', { review: undefined }, 'no-review'],
    ['a review that asks for changes', { review: review({ verdict: 'changes' }) }, 'review-not-pass'],
    ['a rejecting review', { review: review({ verdict: 'reject' }) }, 'review-not-pass'],
    ['a pass for another version of the blueprint', { review: review({ sha256: 'b'.repeat(64) }) }, 'review-stale'],
    ['an expired blueprint', { validity: { valid: false, expired: true, staleRules: [], reasons: ['expired'] } }, 'expired'],
    ['a rule set that moved on', { validity: { valid: false, expired: false, staleRules: ['primary|team'], reasons: ['rule set changed: primary|team (r3 -> r4)'] } }, 'stale-rules'],
  ] as const)('refuses %s', (_name, over, code) => {
    expect(cardEligibility(input(over as Partial<EligibilityInput>))).toMatchObject({ ok: false, code })
  })
})

describe('cardText', () => {
  it('shows the difference and its reach, the review it rests on, the rule versions and what voids it, and says the owner alone decides', () => {
    const text = cardText(entry(), review(), { id: 'del-1', name: 'Orchestrator' }, ['team.create ops', '  现在：（无）'], 72)
    expect(text.question).toContain('bp-1111')
    expect(text.question).toContain(HASH.slice(0, 12))
    for (const part of ['team.create ops', '现在：（无）', 'Orchestrator', 'Reviewer', 'pass', 'checked the diff', 'primary|team r3', '72 小时', '内容哈希变化', '只执行一次', '不自动重试', '观察者', '不执行', '出新内容哈希的蓝图']) expect(text.reason, part).toContain(part)
    expect(text.reason).not.toContain(HASH)
  })
  it('cuts a long difference and says how many lines it left out', () => {
    const lines = Array.from({ length: 80 }, (_, i) => 'line ' + String(i))
    const text = cardText(entry(), review(), { id: 'del-1', name: 'O' }, lines, 72)
    expect(text.reason).toContain('line 59')
    expect(text.reason).not.toContain('line 60\n')
    expect(text.reason).toContain('另有 20 行')
  })
})

describe('BlueprintCardLedger', () => {
  const add = (l: BlueprintCardLedger, card = 'd-1', over: Record<string, string> = {}) => l.add({ blueprint: 'bp-1111', card, sha256: HASH, reviewAt: 'r1', requester: 'del-1', ...over })

  it('takes the one execution once, and writes the claim before it returns', () => {
    const path = ledgerPath()
    const l = new BlueprintCardLedger(path)
    expect(add(l)).toEqual({ ok: true })
    expect(l.claim('bp-1111', 'd-1')).toMatchObject({ ok: true })
    expect(JSON.parse(readFileSync(path, 'utf8')).rows[0]).toMatchObject({ state: 'claimed' })
    expect(l.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'already-claimed' })
  })
  it('a card that is not the row\'s card is refused', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    add(l)
    expect(l.claim('bp-1111', 'd-other')).toMatchObject({ ok: false, code: 'unknown-card' })
    expect(l.claim('bp-9999', 'd-1')).toMatchObject({ ok: false, code: 'unknown-card' })
  })
  it('a claim left by a stop is read back as uncertain, never as open, and is not run again', () => {
    const path = ledgerPath()
    const l = new BlueprintCardLedger(path)
    add(l); l.claim('bp-1111', 'd-1')
    const again = new BlueprintCardLedger(path)
    expect(again.get('bp-1111')).toMatchObject({ state: 'uncertain' })
    expect(again.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'already-claimed' })
    expect(again.plan('bp-1111', HASH, 'r1')).toMatchObject({ action: 'refuse', code: 'already-claimed' })
  })
  it('a claim that cannot be written is not taken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-card-'))
    const path = join(dir, 'ledger.json')
    const l = new BlueprintCardLedger(path)
    add(l)
    mkdirSync(path + '.' + String(process.pid) + '.tmp') // the temporary file name is taken by a directory: every write fails
    expect(l.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'not-saved' })
    expect(l.get('bp-1111')).toMatchObject({ state: 'open' })
  })
  it('a card that cannot be recorded is not raised', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-card-'))
    const path = join(dir, 'ledger.json')
    const l = new BlueprintCardLedger(path)
    mkdirSync(path + '.' + String(process.pid) + '.tmp')
    expect(add(l)).toMatchObject({ ok: false, code: 'not-saved' })
    expect(l.get('bp-1111')).toBeUndefined()
  })
  it('release gives a claim back only while it is claimed, so the once is not spent when the decision was not saved', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    add(l); l.claim('bp-1111', 'd-1'); l.release('bp-1111', 'd-1')
    expect(l.get('bp-1111')).toMatchObject({ state: 'open' })
    expect(l.claim('bp-1111', 'd-1')).toMatchObject({ ok: true })
    l.finish('bp-1111', 'd-1', 'done'); l.release('bp-1111', 'd-1')
    expect(l.get('bp-1111')).toMatchObject({ state: 'done' })
  })
  it('plan: a new blueprint gets a card; the same hash and review reuse the open one; a new review supersedes it', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    expect(l.plan('bp-1111', HASH, 'r1')).toEqual({ action: 'create' })
    add(l)
    expect(l.plan('bp-1111', HASH, 'r1')).toEqual({ action: 'reuse', card: 'd-1' })
    expect(l.plan('bp-1111', HASH, 'r2')).toEqual({ action: 'create' })
    expect(add(l, 'd-2', { reviewAt: 'r2' })).toEqual({ ok: true, superseded: 'd-1' })
    expect(l.byCard('d-1')).toBeUndefined()
    expect(l.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'unknown-card' })
  })
  it('a declined review does not raise the card again; a new review does', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    add(l); l.decline('bp-1111', 'd-1')
    expect(l.plan('bp-1111', HASH, 'r1')).toMatchObject({ action: 'refuse', code: 'declined' })
    expect(l.plan('bp-1111', HASH, 'r2')).toEqual({ action: 'create' })
  })
  it('only a claimed row is finished, and only an open one declined or voided', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    add(l)
    l.finish('bp-1111', 'd-1', 'done')
    expect(l.get('bp-1111')).toMatchObject({ state: 'open' })
    l.claim('bp-1111', 'd-1'); l.decline('bp-1111', 'd-1'); l.void('bp-1111', 'd-1', 'x')
    expect(l.get('bp-1111')).toMatchObject({ state: 'claimed' })
    l.finish('bp-1111', 'd-1', 'failed', 'boom')
    expect(l.get('bp-1111')).toMatchObject({ state: 'failed', note: 'boom' })
  })
  it('keeps at most the cap of rows and drops finished ones first', () => {
    const l = new BlueprintCardLedger(ledgerPath())
    for (let i = 0; i < 405; i += 1) { l.add({ blueprint: 'bp-' + String(i), card: 'd-' + String(i), sha256: HASH, reviewAt: 'r', requester: 'del-1' }); if (i < 3) { l.claim('bp-' + String(i), 'd-' + String(i)); l.finish('bp-' + String(i), 'd-' + String(i), 'done') } }
    expect(l.get('bp-0')).toBeUndefined()
    expect(l.get('bp-3')).toBeDefined() // an open card is never the one dropped
    expect(l.get('bp-404')).toBeDefined()
  })
})

function world(over: { entry?: unknown; review?: unknown; thread?: unknown; staffing?: boolean; agree?: () => Promise<unknown>; propose?: (...a: string[]) => string | undefined; withdraw?: (card: string) => void; validity?: { revision?: number } } = {}) {
  const state = { off: false, entry: 'entry' in over ? over.entry : entry(), review: 'review' in over ? over.review : review(), thread: 'thread' in over ? over.thread : thread(), now: Date.parse('2026-12-06T12:00:00.000Z'), revision: over.validity?.revision ?? 3 }
  const agree = vi.fn(over.agree ?? (async () => ({ ok: true, entry: { state: 'done' } })))
  const propose = vi.fn(over.propose ?? (() => 'd-1'))
  const withdraw = vi.fn(over.withdraw ?? (() => {}))
  const logged: string[] = []
  const deps: BlueprintCardDeps = {
    staffing: () => over.staffing === false || state.off ? undefined : ({ get: () => state.entry, agree } as never),
    reviewOf: () => state.review as never,
    threadOf: () => state.thread as never,
    ruleRevision: () => state.revision,
    diff: () => ['team.create ops'],
    now: () => state.now,
    ttlHours: 72,
    propose,
    withdraw,
    log: message => { logged.push(message) },
  }
  const cards = new BlueprintCards(deps, new BlueprintCardLedger(ledgerPath()))
  return { cards, state, agree, propose, withdraw, logged }
}

describe('BlueprintCards', () => {
  it('raises one card for a reviewed blueprint, and the same review gets the same card', () => {
    const w = world()
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-1' })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-1', reused: true })
    expect(w.propose).toHaveBeenCalledTimes(1)
    expect(w.propose.mock.calls[0]![1]).toContain('bp-1111')
  })
  it('raises nothing without a pass, without a delegate\'s request, or when the blueprint moved on', () => {
    for (const [over, code] of [[{ review: undefined }, 'no-review'], [{ review: review({ verdict: 'reject' }) }, 'review-not-pass'], [{ thread: undefined }, 'no-delegate-request'], [{ thread: thread(null) }, 'no-delegate-request'], [{ entry: entry({ state: 'refused' }) }, 'not-awaiting'], [{ review: review({ sha256: 'c'.repeat(64) }) }, 'review-stale']] as const) {
      const w = world(over as never)
      expect(w.cards.raise('bp-1111'), code).toMatchObject({ ok: false, code })
      expect(w.propose).not.toHaveBeenCalled()
    }
    const behind = world({ validity: { revision: 4 } })
    expect(behind.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'stale-rules' })
    const late = world(); late.state.now = Date.parse('2026-12-10T12:00:00.000Z')
    expect(late.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'expired' })
    expect(world({ staffing: false }).cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'no-staffing' })
  })
  it('a card that the ledger cannot record is not raised', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-card-'))
    const path = join(dir, 'ledger.json')
    mkdirSync(path + '.' + String(process.pid) + '.tmp')
    const w = world()
    const cards = new BlueprintCards({ ...(w.cards as unknown as { d: BlueprintCardDeps }).d }, new BlueprintCardLedger(path))
    expect(cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'not-saved' })
  })
  it('a claimed blueprint whose executor is gone by the time it runs is recorded as failed, not left claimed', async () => {
    const w = world()
    w.cards.raise('bp-1111'); w.cards.claim('bp-1111', 'd-1')
    w.state.off = true
    await w.cards.run('bp-1111', 'd-1', 'via')
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'failed', note: 'no staffing executor' })
  })
  it('says so when the node has no team to hold the card', () => {
    const w = world({ propose: () => undefined })
    expect(w.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'no-team' })
    expect(w.cards.ledger.get('bp-1111')).toBeUndefined()
  })
  it('approval takes the claim once and runs the blueprint once with the card named as the owner\'s agreement', async () => {
    const w = world()
    w.cards.raise('bp-1111')
    const claimed = w.cards.claim('bp-1111', 'd-1')
    expect(claimed).toMatchObject({ ok: true })
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'already-claimed' })
    await w.cards.run('bp-1111', 'd-1', 'owner browser P0 card d-1 hash aaaaaaaaaaaa')
    expect(w.agree).toHaveBeenCalledTimes(1)
    expect(w.agree).toHaveBeenCalledWith('bp-1111', 'owner browser P0 card d-1 hash aaaaaaaaaaaa')
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'done' })
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
  })
  it.each([
    ['the blueprint\'s content', (w: ReturnType<typeof world>) => { w.state.entry = entry({ hash: 'd'.repeat(64) }); w.state.review = review({ sha256: 'd'.repeat(64) }) }, 'stale'],
    ['its review', (w: ReturnType<typeof world>) => { w.state.review = review({ at: '2026-12-06T11:30:00.000Z' }) }, 'stale'],
    ['who requested it', (w: ReturnType<typeof world>) => { w.state.thread = thread('del-9') }, 'stale'],
    ['the review turning to changes', (w: ReturnType<typeof world>) => { w.state.review = review({ verdict: 'changes' }) }, 'review-not-pass'],
    ['a rule revision', (w: ReturnType<typeof world>) => { w.state.revision = 4 }, 'stale-rules'],
    ['the expiry', (w: ReturnType<typeof world>) => { w.state.now = Date.parse('2026-12-10T12:00:00.000Z') }, 'expired'],
    ['the blueprint being withdrawn', (w: ReturnType<typeof world>) => { w.state.entry = entry({ state: 'withdrawn' }) }, 'not-awaiting'],
  ] as const)('approval after %s changed voids the card and runs nothing', async (_name, change, code) => {
    const w = world()
    w.cards.raise('bp-1111')
    change(w)
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code })
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'superseded' })
    expect(w.agree).not.toHaveBeenCalled()
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
  })
  it('a card the ledger does not know cannot be approved', () => {
    const w = world()
    expect(w.cards.claim('bp-1111', 'd-forged')).toMatchObject({ ok: false, code: 'unknown-card' })
    w.cards.raise('bp-1111')
    expect(w.cards.claim('bp-9999', 'd-1')).toMatchObject({ ok: false, code: 'unknown-card' })
  })
  it('an executor that refuses is recorded as failed, one that throws as uncertain, and neither runs again', async () => {
    const refused = world({ agree: async () => ({ ok: false, code: 'wrong-host', error: 'not for this host' }) })
    refused.cards.raise('bp-1111'); refused.cards.claim('bp-1111', 'd-1'); await refused.cards.run('bp-1111', 'd-1', 'via')
    expect(refused.cards.ledger.get('bp-1111')).toMatchObject({ state: 'failed', note: 'wrong-host: not for this host' })
    const thrown = world({ agree: async () => { throw new Error('disk gone') } })
    thrown.cards.raise('bp-1111'); thrown.cards.claim('bp-1111', 'd-1'); await thrown.cards.run('bp-1111', 'd-1', 'via')
    expect(thrown.cards.ledger.get('bp-1111')).toMatchObject({ state: 'uncertain', note: 'disk gone' })
    expect(thrown.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
    expect(thrown.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'already-claimed' })
  })
  it('declining spends nothing and the declined review is not asked again', () => {
    const w = world()
    w.cards.raise('bp-1111'); w.cards.declined('bp-1111', 'd-1')
    expect(w.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'declined' })
    expect(w.agree).not.toHaveBeenCalled()
  })
  it('a new review of the same blueprint supersedes the open card, and the old card can no longer be approved', () => {
    const w = world(); w.propose.mockReturnValueOnce('d-1').mockReturnValueOnce('d-2')
    w.cards.raise('bp-1111')
    w.state.review = review({ at: '2026-12-06T11:45:00.000Z' })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-2', superseded: 'd-1' })
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
    expect(w.cards.claim('bp-1111', 'd-2')).toMatchObject({ ok: true })
  })
  it('a card that a new review supersedes is taken off the owner\'s desk once, and only that card; a first card, or a reused one, withdraws nothing (#903 gap 2)', () => {
    const w = world(); w.propose.mockReturnValueOnce('d-1').mockReturnValueOnce('d-2')
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-1' })
    expect(w.withdraw).not.toHaveBeenCalled()
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-1', reused: true })
    expect(w.withdraw).not.toHaveBeenCalled()
    w.state.review = review({ at: '2026-12-06T11:45:00.000Z' })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-2', superseded: 'd-1' })
    expect(w.withdraw.mock.calls).toEqual([['d-1']])
    // taken off BEFORE the new card is raised: raised first, an unchanged question would hand the old card back
    expect(w.withdraw.mock.invocationCallOrder[0]).toBeLessThan(w.propose.mock.invocationCallOrder[1]!)
    // raising again on the same review finds the card that stands and withdraws nothing more
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-2', reused: true })
    expect(w.withdraw).toHaveBeenCalledTimes(1)
  })
  it('a new review after the owner declined the old card withdraws nothing: only a card that still stands is taken off the desk', () => {
    const w = world(); w.propose.mockReturnValueOnce('d-1').mockReturnValueOnce('d-2')
    w.cards.raise('bp-1111'); w.cards.declined('bp-1111', 'd-1')
    w.state.review = review({ at: '2026-12-06T11:45:00.000Z' })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-2' })
    expect(w.withdraw).not.toHaveBeenCalled()
  })
  it('when the newer review cannot raise its card, the old card is off the desk and its row no longer says it stands; the next try raises one', () => {
    const w = world(); w.propose.mockReturnValueOnce('d-1').mockReturnValueOnce(undefined).mockReturnValueOnce('d-3')
    w.cards.raise('bp-1111')
    w.state.review = review({ at: '2026-12-06T11:45:00.000Z' })
    expect(w.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'no-team' })
    expect(w.withdraw.mock.calls).toEqual([['d-1']])
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'superseded', card: 'd-1' })
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-3' })
    expect(w.cards.claim('bp-1111', 'd-3')).toMatchObject({ ok: true })
  })
  it('a card the ledger could not record is taken off the desk again, so no card stands that an approval would refuse', () => {
    const w = world(); w.propose.mockReturnValueOnce('d-1')
    vi.spyOn(w.cards.ledger, 'add').mockReturnValueOnce({ ok: false, code: 'not-saved', error: 'disk' })
    expect(w.cards.raise('bp-1111')).toMatchObject({ ok: false, code: 'not-saved' })
    expect(w.withdraw.mock.calls).toEqual([['d-1']])
  })
  it('a card that could not be taken off the desk is logged, the new card stands, and the old one is still void in the ledger', () => {
    const w = world({ withdraw: () => { throw new Error('desk gone') } }); w.propose.mockReturnValueOnce('d-1').mockReturnValueOnce('d-2')
    w.cards.raise('bp-1111')
    w.state.review = review({ at: '2026-12-06T11:45:00.000Z' })
    expect(w.cards.raise('bp-1111')).toEqual({ ok: true, card: 'd-2', superseded: 'd-1' })
    expect(w.logged.some(line => line.includes('d-1') && line.includes('desk gone'))).toBe(true)
    expect(w.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false })
    expect(w.cards.claim('bp-1111', 'd-2')).toMatchObject({ ok: true })
  })

  // #903 P1 review, suggested: withdrawn() on its own, both ways and the cases where it must do nothing.
  it('withdrawn() voids the open card and returns it, with the reason in the note and with a plain note when there is none', () => {
    const stated = world(); stated.cards.raise('bp-1111')
    expect(stated.cards.withdrawn('bp-1111', 'no longer needed')).toBe('d-1')
    expect(stated.cards.ledger.get('bp-1111')).toMatchObject({ state: 'superseded', note: 'the blueprint was withdrawn: no longer needed' })
    // A later approval of that card is refused: the ledger row is superseded, so it reads as stale.
    expect(stated.cards.claim('bp-1111', 'd-1')).toMatchObject({ ok: false, code: 'stale' })
    expect(stated.agree).not.toHaveBeenCalled()
    const bare = world(); bare.cards.raise('bp-1111')
    expect(bare.cards.withdrawn('bp-1111')).toBe('d-1')
    expect(bare.cards.ledger.get('bp-1111')).toMatchObject({ state: 'superseded', note: 'the blueprint was withdrawn' })
  })

  it('withdrawn() changes nothing and returns undefined for an unknown blueprint, or one whose card is not open', () => {
    const w = world()
    expect(w.cards.withdrawn('bp-nope')).toBeUndefined()
    w.cards.raise('bp-1111')
    expect(w.cards.withdrawn('bp-nope')).toBeUndefined()
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'open' })
    // Declined: the owner already decided; a later withdrawal does not rewrite it.
    w.cards.declined('bp-1111', 'd-1')
    expect(w.cards.withdrawn('bp-1111')).toBeUndefined()
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'declined' })
  })
})

describe('constants', () => {
  it('the two options are what the host and the face check against', () => {
    expect([BLUEPRINT_APPROVE, BLUEPRINT_DECLINE]).toEqual(['批准执行', '不执行'])
  })
})

describe('#903 (3): what the card covers', () => {
  const touching = () => entry({ cards: { primary: { card: 'c-1', state: 'open' }, 't-2': { card: 'c-2', state: 'open' } }, ops: [{ op: 'team.rules.set', params: { team: 'primary' } }, { op: 'member.add', params: { team: 't-2' } }, { op: 'member.retire', params: { team: 't-2' } }] } as never)

  it('lists each touched team and its changes above the difference, so a long difference cannot push them out', () => {
    const text = cardText(touching(), review(), { id: 'del-1', name: 'O' }, Array.from({ length: 80 }, (_, i) => 'x'.repeat(100) + String(i)), 72).reason
    expect(text).toContain('- primary：team.rules.set')
    expect(text).toContain('- t-2：member.add、member.retire')
    expect(text.indexOf('- t-2：')).toBeLessThan(text.indexOf('差异与影响'))
    expect(cardText(entry(), review(), { id: 'del-1', name: 'O' }, [], 72).reason).not.toContain('涉及已有团队')
  })

  it('records what the card covers and hands exactly that to the executor', async () => {
    const w = world({ entry: touching() })
    w.cards.raise('bp-1111'); w.cards.claim('bp-1111', 'd-1'); await w.cards.run('bp-1111', 'd-1', 'via')
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ covers: ['primary', 't-2'], state: 'done' })
    expect(w.agree).toHaveBeenCalledWith('bp-1111', 'via', { covers: ['primary', 't-2'] })
  })

  it.each(['failed', 'partial', 'refused'])('a change that ends %s is not recorded as done', async state => {
    const w = world({ agree: async () => ({ ok: true, entry: { state, reason: 'why' } }) })
    w.cards.raise('bp-1111'); w.cards.claim('bp-1111', 'd-1'); await w.cards.run('bp-1111', 'd-1', 'via')
    expect(w.cards.ledger.get('bp-1111')).toMatchObject({ state: 'failed', note: state + ': why' })
  })
})
