/**
 * #903 P0 编制卡 (docs/design/903-sdk-user-builder.md §3): a blueprint a delegate asked for gets a node-local P0 decision card
 * once it holds a valid `pass` review. Only the browser owner can decide that card; the host then carries the blueprint out
 * once. A delegate's request is never consent, and no model, delegate, team approver, observer or generic SDK decision
 * can stand in for the browser owner.
 *
 * This file holds the parts that do not touch the host: whether a blueprint may have a card, the card's text, the one-shot
 * claim ledger, and `BlueprintCards`, which ties them to the staffing executor. It does not depend on #1043's structured
 * consent, and the owner's own typed consent in the builder session (TB4) is left exactly as it was.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { evaluateBlueprintValidity, type BlueprintReviewRecord, type BlueprintValidity, type BuilderRequestThread } from './builder-requests.ts'
import type { StaffingEntry, StaffingExecutor } from './staffing.ts'

export const BLUEPRINT_APPROVE = '批准执行'
export const BLUEPRINT_DECLINE = '不执行'
/** The ledger keeps this many rows; the oldest finished ones go first. */
export const BLUEPRINT_LEDGER_MAX = 400

export interface CardRefusal { readonly ok: false; readonly code: string; readonly error: string }

export interface EligibilityInput {
  readonly entry: StaffingEntry | undefined
  readonly review: BlueprintReviewRecord | undefined
  readonly thread: BuilderRequestThread | undefined
  readonly validity: BlueprintValidity
}

/**
 * Whether a blueprint may have a P0 card (and whether a card that already exists may still be approved): it is awaiting; a
 * delegate's request is bound to it (a request the browser owner made themselves, or a blueprint drafted in the session, takes
 * the typed-consent way, so there is nobody to tell the requester from the approver); it holds a `pass` review at its current
 * content hash; and it is neither expired nor behind on rule revisions.
 */
export function cardEligibility(input: EligibilityInput): { readonly ok: true; readonly requester: { readonly id: string; readonly name: string } } | CardRefusal {
  const { entry, review, thread, validity } = input
  if (entry === undefined) return { ok: false, code: 'no-blueprint', error: 'there is no such blueprint on this host' }
  if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `blueprint ${entry.id} is ${entry.state}` }
  if (thread === undefined || thread.requester.id === null) {
    return { ok: false, code: 'no-delegate-request', error: `blueprint ${entry.id} is not bound to an owner delegate's request: the P0 card is only for blueprints a delegate asked for; approve it in the builder session as before` }
  }
  if (review === undefined) return { ok: false, code: 'no-review', error: `blueprint ${entry.id} has no review: no pass, no card` }
  if (review.verdict !== 'pass') return { ok: false, code: 'review-not-pass', error: `the review of blueprint ${entry.id} is ${review.verdict}, not pass` }
  if (review.sha256 !== entry.hash) return { ok: false, code: 'review-stale', error: `the pass review was for another version of blueprint ${entry.id}; review the current one` }
  if (!validity.valid) return { ok: false, code: validity.expired ? 'expired' : 'stale-rules', error: validity.reasons.join('; ') }
  return { ok: true, requester: { id: thread.requester.id, name: thread.requester.name } }
}

const DIFF_LINES_MAX = 60

/** The existing teams a change touches: each has a confirmation card of its own, which an approval of the P0 card stands in for. */
export const coveredTeams = (entry: Pick<StaffingEntry, 'cards'>): string[] => Object.keys(entry.cards ?? {})

/** The card's question and reason: what the owner is asked, the difference and its reach, the review it rests on, and what voids it. */
export function cardText(entry: StaffingEntry, review: BlueprintReviewRecord, requester: { readonly id: string; readonly name: string }, diff: readonly string[], ttlHours: number): { readonly question: string; readonly reason: string } {
  const summary = (entry.summary ?? '').replace(/\s+/g, ' ').trim() || entry.id
  const sha = entry.hash.slice(0, 12)
  const shown = diff.slice(0, DIFF_LINES_MAX)
  const bases = Object.entries(entry.bases ?? {}).map(([key, revision]) => `${key} r${String(revision)}`)
  // #903 (3): placed above the difference, so a long difference cannot push out what this one approval also confirms.
  const teams = coveredTeams(entry).map(team => `- ${team}：${entry.ops.filter(input => input.params.team === team).map(input => input.op).join('、')}`)
  const reason = [
    `蓝图 ${entry.id}（内容哈希 ${sha}）：${summary}`,
    `来源：属主代理「${requester.name}」的需求；代理的需求不算同意，只有你在浏览器里批准才执行。`,
    '',
    ...(teams.length > 0 ? ['涉及已有团队（批准本卡同时代替这些团队的确认卡，当场执行，那些团队卡随即撤下）：', ...teams, ''] : []),
    '差异与影响：',
    ...(shown.length > 0 ? shown : ['（没有差异行）']),
    ...(diff.length > shown.length ? [`……另有 ${String(diff.length - shown.length)} 行，见蓝图视图。`] : []),
    '',
    `评审依据：${review.reviewer.name} 于 ${review.at} 对哈希 ${review.sha256.slice(0, 12)} 评为 pass${review.notes.trim() !== '' ? `；备注：${review.notes.trim()}` : ''}`,
    `规则版本：${bases.length > 0 ? bases.join('、') : '（不改已有团队的规则）'}`,
    `失效条件：内容哈希变化；所涉规则版本变化；超过 ${String(ttlHours)} 小时；蓝图不再待批；目标宿主不符。任一发生即拒绝执行，要求重新评审、重新确认。`,
    `选「${BLUEPRINT_DECLINE}」：这份蓝图不执行，这张卡不再复活；要改就让代理回答顾问，出新内容哈希的蓝图，重新评审后才会有新卡。`,
    '批准后宿主只执行一次；已执行不重放，结果未知不自动重试。代理、模型、团队批准人、观察者和通用 SDK 决卡都不能代批。',
  ].join('\n')
  return { question: `批准执行代理需求产生的编制蓝图 ${entry.id}（${sha}）？`, reason }
}

export type CardState = 'open' | 'claimed' | 'done' | 'failed' | 'uncertain' | 'declined' | 'superseded'

export interface CardRecord {
  readonly blueprint: string
  readonly card: string
  /** The blueprint's content hash and the review's time this card was raised for: the card is void for any other. */
  readonly sha256: string
  readonly reviewAt: string
  readonly requester: string
  /** #903 (3): the existing teams whose confirmation this card's text says it stands in for. Absent: none, or a card raised before that. */
  readonly covers?: readonly string[]
  state: CardState
  readonly at: string
  claimedAt?: string
  finishedAt?: string
  note?: string
}

/**
 * The claim ledger: one row per blueprint. A claim is written to disk before anything runs and succeeds once, so an approval
 * (or a replay of it) cannot start a second execution. A row left `claimed` by a restart is `uncertain`: it is never retried.
 */
export class BlueprintCardLedger {
  private rows: CardRecord[] = []

  constructor(private readonly path: string, private readonly now: () => Date = () => new Date()) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { rows?: unknown }
      if (Array.isArray(raw.rows)) this.rows = raw.rows.filter((row): row is CardRecord => typeof row === 'object' && row !== null && typeof (row as CardRecord).blueprint === 'string' && typeof (row as CardRecord).card === 'string')
    } catch { /* No ledger yet, or one that cannot be read: start empty. */ }
    let interrupted = false
    for (const row of this.rows) if (row.state === 'claimed') { row.state = 'uncertain'; row.note = 'the host stopped between the claim and its result'; row.finishedAt = this.now().toISOString(); interrupted = true }
    if (interrupted) this.save()
  }

  get(blueprint: string): CardRecord | undefined { return this.rows.find(row => row.blueprint === blueprint) }
  byCard(card: string): CardRecord | undefined { return this.rows.find(row => row.card === card) }

  /** What raising a card for this blueprint at this hash and review means: a new card, the one already open, or a refusal. */
  plan(blueprint: string, sha256: string, reviewAt: string): { readonly action: 'create' } | { readonly action: 'reuse'; readonly card: string } | ({ readonly action: 'refuse' } & CardRefusal) {
    const row = this.get(blueprint)
    if (row === undefined) return { action: 'create' }
    if (row.state === 'claimed' || row.state === 'done' || row.state === 'failed' || row.state === 'uncertain') return { action: 'refuse', ok: false, code: 'already-claimed', error: `blueprint ${blueprint} was already approved on card ${row.card} (${row.state}); a claimed blueprint is not run again` }
    if (row.sha256 === sha256 && row.reviewAt === reviewAt) {
      if (row.state === 'open') return { action: 'reuse', card: row.card }
      if (row.state === 'declined') return { action: 'refuse', ok: false, code: 'declined', error: `the owner declined this review of blueprint ${blueprint}; record a new review to ask again` }
    }
    return { action: 'create' }
  }

  /** Record a new open card; an older open card of the same blueprint is marked superseded and returned. */
  add(record: Omit<CardRecord, 'state' | 'at'>): { readonly ok: true; readonly superseded?: string } | CardRefusal {
    const before = this.rows
    const old = this.get(record.blueprint)
    const superseded = old?.state === 'open' ? old.card : undefined
    if (superseded !== undefined) old!.state = 'superseded'
    this.rows = [...this.rows.filter(row => row.blueprint !== record.blueprint), { ...record, state: 'open', at: this.now().toISOString() }]
    while (this.rows.length > BLUEPRINT_LEDGER_MAX) {
      const drop = this.rows.findIndex(row => row.state !== 'open' && row.state !== 'claimed')
      if (drop < 0) break
      this.rows.splice(drop, 1)
    }
    if (!this.save()) { this.rows = before; if (superseded !== undefined) old!.state = 'open'; return { ok: false, code: 'not-saved', error: 'the card ledger could not be written; no card was raised' } }
    return { ok: true, ...(superseded !== undefined ? { superseded } : {}) }
  }

  /** Take the one execution of a card: only an open card of the current row, and the claim is on disk before this returns. */
  claim(blueprint: string, card: string): { readonly ok: true; readonly row: CardRecord } | CardRefusal {
    const row = this.get(blueprint)
    if (row === undefined || row.card !== card) return { ok: false, code: 'unknown-card', error: `card ${card} is not the card of blueprint ${blueprint}` }
    if (row.state !== 'open') return { ok: false, code: row.state === 'superseded' ? 'stale' : 'already-claimed', error: `this card is ${row.state}: it cannot be approved again` }
    row.state = 'claimed'; row.claimedAt = this.now().toISOString()
    if (!this.save()) { row.state = 'open'; delete row.claimedAt; return { ok: false, code: 'not-saved', error: 'the claim could not be written; nothing was run' } }
    return { ok: true, row }
  }

  /** Give a claim back: only before anything ran (the decision could not be saved), so the once is not spent. */
  release(blueprint: string, card: string): void {
    const row = this.get(blueprint)
    if (row === undefined || row.card !== card || row.state !== 'claimed') return
    row.state = 'open'; delete row.claimedAt; this.save()
  }

  /** A card is void (its blueprint changed or its review no longer stands): it is never approved. */
  void(blueprint: string, card: string, note: string): void {
    const row = this.get(blueprint)
    if (row === undefined || row.card !== card || row.state !== 'open') return
    row.state = 'superseded'; row.note = note; row.finishedAt = this.now().toISOString(); this.save()
  }

  decline(blueprint: string, card: string): void {
    const row = this.get(blueprint)
    if (row === undefined || row.card !== card || row.state !== 'open') return
    row.state = 'declined'; row.finishedAt = this.now().toISOString(); this.save()
  }

  finish(blueprint: string, card: string, state: 'done' | 'failed' | 'uncertain', note?: string): void {
    const row = this.get(blueprint)
    if (row === undefined || row.card !== card || row.state !== 'claimed') return
    row.state = state; row.finishedAt = this.now().toISOString(); if (note !== undefined) row.note = note.slice(0, 500)
    this.save()
  }

  private save(): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${String(process.pid)}.tmp`
      writeFileSync(temporary, JSON.stringify({ version: 1, rows: this.rows }), { mode: 0o600 })
      renameSync(temporary, this.path)
      return true
    } catch { return false }
  }
}

/** What the cards need from the node. */
export interface BlueprintCardDeps {
  readonly staffing: () => StaffingExecutor | undefined
  readonly reviewOf: (blueprint: string) => BlueprintReviewRecord | undefined
  readonly threadOf: (entry: StaffingEntry) => BuilderRequestThread | undefined
  readonly ruleRevision: (teamId: string, scope: string) => number | undefined
  readonly diff: (entry: StaffingEntry) => readonly string[]
  readonly now: () => number
  readonly ttlHours: number
  /** Raise the card on the node's primary team; its id, or undefined when this node has no team to hold it. */
  readonly propose: (blueprint: string, question: string, reason: string) => string | undefined
  /** Take one undecided card off the owner's desk (the card an older review raised, when a newer review raises its own). */
  readonly withdraw: (card: string) => void
  readonly log: (message: string) => void
}

export type RaiseResult = { readonly ok: true; readonly card: string; readonly reused?: true; readonly superseded?: string } | CardRefusal

export class BlueprintCards {
  constructor(private readonly d: BlueprintCardDeps, readonly ledger: BlueprintCardLedger) {}

  private inputs(blueprint: string): EligibilityInput {
    const entry = this.d.staffing()?.get(blueprint)
    return { entry, review: this.d.reviewOf(blueprint), thread: entry === undefined ? undefined : this.d.threadOf(entry), validity: entry === undefined ? { valid: false, expired: false, staleRules: [], reasons: [] } : evaluateBlueprintValidity(entry, this.d.ruleRevision, this.d.now()) }
  }

  /** Take one card off the owner's desk; a failure is logged, never thrown (the ledger already decides what may run). */
  private takeOffDesk(blueprint: string, card: string): void {
    try { this.d.withdraw(card) } catch (error) { this.d.log(`blueprint ${blueprint}: card ${card} could not be taken off the desk: ${String(error)}`) }
  }

  /** Raise (or find) the card of a reviewed blueprint. Nothing runs. */
  raise(blueprint: string): RaiseResult {
    if (this.d.staffing() === undefined) return { ok: false, code: 'no-staffing', error: 'this host has no staffing executor' }
    const inputs = this.inputs(blueprint)
    const eligible = cardEligibility(inputs)
    if (!eligible.ok) return eligible
    const entry = inputs.entry!, review = inputs.review!
    const plan = this.ledger.plan(entry.id, entry.hash, review.at)
    if (plan.action === 'refuse') return { ok: false, code: plan.code, error: plan.error }
    if (plan.action === 'reuse') return { ok: true, card: plan.card, reused: true }
    // A blueprint has at most one open card on the owner's desk: the card an older review raised comes off it BEFORE the new one
    // is raised. Raised first, an unchanged question (same content hash) would find the old card and hand it back, with the old
    // review's text, and taking "the old card" off would take the new one with it.
    const standing = this.ledger.get(entry.id)
    const stale = standing?.state === 'open' ? standing.card : undefined
    if (stale !== undefined) this.takeOffDesk(entry.id, stale)
    const text = cardText(entry, review, eligible.requester, this.d.diff(entry), this.d.ttlHours)
    const card = this.d.propose(entry.id, text.question, text.reason)
    if (card === undefined) {
      // The old card is off the desk and nothing replaced it: its row must not say it still stands.
      if (stale !== undefined) this.ledger.void(entry.id, stale, 'a newer review could not raise its card')
      return { ok: false, code: 'no-team', error: 'this node has no superagent team to hold the card; approve the blueprint in the builder session' }
    }
    const covers = coveredTeams(entry)
    const added = this.ledger.add({ blueprint: entry.id, card, sha256: entry.hash, reviewAt: review.at, requester: eligible.requester.id, ...(covers.length > 0 ? { covers } : {}) })
    if (!added.ok) { this.takeOffDesk(entry.id, card); return added }
    return { ok: true, card, ...(added.superseded !== undefined ? { superseded: added.superseded } : {}) }
  }

  /**
   * The owner approved a card: look at everything again as it is now, and take the one execution. Any change since the card was
   * raised (hash, review, rule revisions, expiry, state) voids the card and nothing runs.
   */
  claim(blueprint: string, card: string): { readonly ok: true; readonly entry: StaffingEntry } | CardRefusal {
    const row = this.ledger.byCard(card)
    if (row === undefined || row.blueprint !== blueprint) return { ok: false, code: 'unknown-card', error: `card ${card} is not a card of this host's ledger` }
    const inputs = this.inputs(blueprint)
    const eligible = cardEligibility(inputs)
    if (!eligible.ok) { this.ledger.void(blueprint, card, eligible.code); return eligible }
    const entry = inputs.entry!, review = inputs.review!
    if (row.sha256 !== entry.hash || row.reviewAt !== review.at || row.requester !== eligible.requester.id) {
      this.ledger.void(blueprint, card, 'the blueprint, its review or its request changed since the card was raised')
      return { ok: false, code: 'stale', error: `blueprint ${blueprint} or its review changed since this card was raised: it is void, ask for a new review` }
    }
    const claimed = this.ledger.claim(blueprint, card)
    if (!claimed.ok) return claimed
    return { ok: true, entry }
  }

  /** Run a claimed blueprint through the executor, once. A failure is recorded and never retried. */
  async run(blueprint: string, card: string, via: string): Promise<void> {
    const staffing = this.d.staffing()
    if (staffing === undefined) { this.ledger.finish(blueprint, card, 'failed', 'no staffing executor'); return }
    try {
      // Only what the owner read on this card is covered: a card raised without that line leaves the team cards to be decided.
      const covers = this.ledger.get(blueprint)?.covers
      const out = covers === undefined ? await staffing.agree(blueprint, via) : await staffing.agree(blueprint, via, { covers })
      if (!out.ok) { this.ledger.finish(blueprint, card, 'failed', `${out.code}: ${out.error}`); this.d.log(`blueprint ${blueprint} was not run: ${out.error}`); return }
      const { state, reason } = out.entry
      if (state === 'failed' || state === 'partial' || state === 'refused') this.ledger.finish(blueprint, card, 'failed', `${state}: ${reason ?? ''}`)
      else this.ledger.finish(blueprint, card, 'done', state)
    } catch (error) {
      this.ledger.finish(blueprint, card, 'uncertain', String((error as Error)?.message ?? error))
      this.d.log(`blueprint ${blueprint}: the result is not known (${String((error as Error)?.message ?? error)}); it is not retried`)
    }
  }

  declined(blueprint: string, card: string): void { this.ledger.decline(blueprint, card) }
  release(blueprint: string, card: string): void { this.ledger.release(blueprint, card) }

  /**
   * #903 P1: the blueprint was withdrawn, so what the owner is being asked to approve no longer exists. The card is void
   * from this moment, not from the moment the owner tries to approve it. Returns the card that was void, if one was open.
   */
  withdrawn(blueprint: string, reason?: string): string | undefined {
    return this.ended(blueprint, reason === undefined ? 'the blueprint was withdrawn' : `the blueprint was withdrawn: ${reason}`)
  }

  /** The blueprint is over by some other way than this card: an open card is void. Returns that card, if one was open. */
  ended(blueprint: string, note: string): string | undefined {
    const row = this.ledger.get(blueprint)
    if (row === undefined || row.state !== 'open') return undefined
    this.ledger.void(blueprint, row.card, note.slice(0, 500))
    return row.card
  }
}
