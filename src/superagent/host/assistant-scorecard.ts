/**
 * #931 R3e (design docs/design/931-team-assistant-remaining-design.md §2.3 A & C): J assistant self-scorecard core.
 *
 * Pure 7-layer scorecard derived from existing host ledgers (tickets, decisions, assistant events, assistant audit, and
 * optional prompt-templates / verification signals):
 * 1. results: ready outcomes count & minutes since latest ready report
 * 2. ownerBurden: owner-handled decisions, waiting cards, and mean owner handling time
 * 3. teamFlow: accumulated FREE/HALT minutes, event-to-settle response delay, PILE/JAM counts
 * 4. interventions: total moves by method, reviewed ratio, adoption rate, and interrupted-good-direction count
 * 5. decisions: observer decisions total, 24h owner override rate, repeated target-kind count
 * 6. claimAccuracy: verified false-completion count (`unavailable` when no post-hoc verifier is wired)
 * 7. selfBalance: observer's own lesson balance (`unavailable` when `dsh-prompt-templates` is absent) & negation density
 *
 * Honesty & low-sample discipline:
 * - Missing/unwired data sources explicitly report `status: 'unavailable'` (never fabricate 0/0 or pass fake counts).
 * - Sample-gated ratios (`reviewedRatio`, `overrideRate`) NEVER breach `SELF` thresholds below their minimum sample sizes
 *   (`minReviewSamples = 5`, `minDecisionSamples = 5`), preventing noisy alerts on small samples.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-scorecard
 */

/** Hard thresholds that trigger the `SELF` assistant event (design §2.3 A & C). */
export interface ScorecardThresholds {
  /** Minimum reviewed intervention ratio (`< 0.8` triggers `SELF` when `totalMoves >= minReviewSamples`). */
  readonly minReviewedRatio: number
  /** Minimum interventions before `reviewedRatio` can trigger `SELF`. */
  readonly minReviewSamples: number
  /** Maximum 24h owner override rate (`> 0.2` triggers `SELF` when `decisions.total >= minDecisionSamples`). */
  readonly maxOverrideRate: number
  /** Minimum observer decisions before `overrideRate` can trigger `SELF`. */
  readonly minDecisionSamples: number
  /** Maximum allowed verified false completions (`>= 1` triggers `SELF` immediately when verified). */
  readonly maxFalseCompletions: number
  /** Maximum allowed verified interruptions of a correct direction (`>= 1` triggers `SELF` immediately when verified). */
  readonly maxInterruptedGoodDirection: number
}

export const DEFAULT_SCORECARD_THRESHOLDS: ScorecardThresholds = Object.freeze({
  minReviewedRatio: 0.8,
  minReviewSamples: 5,
  maxOverrideRate: 0.2,
  minDecisionSamples: 5,
  maxFalseCompletions: 0,
  maxInterruptedGoodDirection: 0,
})

const DEFAULT_NEGATION_ZH = [
  '不要', '不能', '禁止', '严禁', '别', '勿', '不行', '不可',
  '错误', '不对', '失败', '拒绝', '漏了', '遗漏', '违背', '违反',
] as const
const DEFAULT_NEGATION_EN = [
  "don't", 'do not', 'never', 'cannot', "can't", 'must not',
  'wrong', 'failed', 'forbidden', 'missing',
] as const
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SELF_NEGATION_RE = new RegExp(
  [
    ...[...DEFAULT_NEGATION_ZH].sort((a, b) => b.length - a.length).map(escapeRe),
    ...[...DEFAULT_NEGATION_EN].sort((a, b) => b.length - a.length).map(t => `\\b(?:${escapeRe(t)})\\b`),
  ].join('|'),
  'gi',
)
const SELF_MIN_SAMPLE_CHARS = 100
const SELF_MAX_NEGATION_PER_100 = 2.0
const SELF_LESSONS_UNAVAILABLE = 'dsh-prompt-templates gives no lesson summary on this host'

export interface ScorecardFlowInput {
  readonly available: boolean
  readonly freeMinutes: number
  readonly haltMinutes: number
  readonly pileCount: number
  readonly jamCount: number
  readonly openEventsCount: number
  readonly responseDelaysMs: readonly number[]
}

export interface ScorecardInterventionsInput {
  /** Counts of assistant moves grouped by method (e.g. `steer`, `queue`, `request`, `note`, `decide`, `card`, `api`). */
  readonly byMethod: Readonly<Record<string, number>>
  /** Optional externally-tracked post-move review counts; absent when no review tracker is wired. */
  readonly reviewedCount?: number
  readonly adoptedCount?: number
  /** Optional verified count of steer/prompts that interrupted a correct direction; absent when untracked. */
  readonly interruptedGoodDirectionCount?: number
  readonly unavailableReason?: string
}

export interface ScorecardDecisionsInput {
  /** Total observer-delegated decisions recorded on this team. */
  readonly total: number
  /** Count of those decisions overridden by the owner within the 24h window. */
  readonly overriddenWithin24h: number
  /** Counts by target kind (e.g. `ticket-answer`, `router-receipt`), used to surface repeated card kinds. */
  readonly byTargetKind: Readonly<Record<string, number>>
}

export interface ScorecardOwnerBurdenInput {
  /** Cards decided directly by the owner (or owner delegate, excluding host auto-decisions and observer decisions). */
  readonly ownerDecisionsCount: number
  /** Cards currently waiting on the owner's panel. */
  readonly waitingCardsCount: number
  /** Owner handling durations (`decided.at - card.at`) in ms for owner-decided cards. */
  readonly ownerHandleDurationsMs: readonly number[]
}

export interface ScorecardClaimAccuracyInput {
  /** Number of completion/merge/write claims audited post-hoc; absent when no verifier is wired. */
  readonly checkedCount?: number
  /** Number of verified false completion claims; absent when no verifier is wired. */
  readonly falseCompletionCount?: number
  readonly unavailableReason?: string
}

export interface ScorecardSelfBalanceInput {
  readonly observerSession: string | null
  /** Observer's own lesson counts from `dsh-prompt-templates`; undefined when plugin absent/unreadable. */
  readonly lessons?: { readonly right: number; readonly wrong: number }
  readonly lessonsUnavailableReason?: string
  /** Observer's own recent textual outputs / notes (newest first, up to 5) for negation density. */
  readonly recentTexts: readonly string[]
}

export interface ScorecardInput {
  readonly nowMs: number
  readonly results: {
    readonly readyCount: number
    readonly lastReadyAtMs: number | null
  }
  readonly ownerBurden: ScorecardOwnerBurdenInput
  readonly teamFlow: ScorecardFlowInput
  readonly interventions: ScorecardInterventionsInput
  readonly decisions: ScorecardDecisionsInput
  readonly claimAccuracy?: ScorecardClaimAccuracyInput
  readonly selfBalance: ScorecardSelfBalanceInput
}

export type SelfBreachMetric = 'reviewedRatio' | 'overrideRate' | 'falseCompletions' | 'interruptedGoodDirection'

export interface SelfBreach {
  readonly metric: SelfBreachMetric
  readonly actual: number
  readonly threshold: number
  readonly summary: string
}

export interface ScorecardReport {
  readonly thresholds: ScorecardThresholds
  readonly results: {
    readonly status: 'ok' | 'no-data'
    readonly readyCount: number
    readonly minutesSinceLastReady: number | null
  }
  readonly ownerBurden: {
    readonly status: 'ok' | 'no-data'
    readonly ownerDecisionsCount: number
    readonly waitingCardsCount: number
    readonly meanHandleMinutes: number | null
  }
  readonly teamFlow: {
    readonly status: 'ok' | 'unavailable'
    readonly freeMinutes: number
    readonly haltMinutes: number
    readonly meanResponseDelayMinutes: number | null
    readonly responseSamples: number
    readonly pileCount: number
    readonly jamCount: number
    readonly openEventsCount: number
  }
  readonly interventions: {
    readonly status: 'ok' | 'insufficient-data' | 'unavailable'
    readonly totalMoves: number
    readonly byMethod: Readonly<Record<string, number>>
    readonly reviewedCount: number | null
    readonly reviewedRatio: number | null
    readonly adoptedCount: number | null
    readonly adoptionRate: number | null
    readonly interruptedGoodDirectionCount: number | null
    readonly reason?: string
  }
  readonly decisions: {
    readonly status: 'ok' | 'no-data'
    readonly total: number
    readonly overriddenWithin24h: number
    readonly overrideRate: number | null
    readonly repeatedTargetKinds: Readonly<Record<string, number>>
    readonly repeatedCount: number
  }
  readonly claimAccuracy: {
    readonly status: 'ok' | 'unavailable'
    readonly checkedCount: number | null
    readonly falseCompletionCount: number | null
    readonly reason?: string
  }
  readonly selfBalance: {
    readonly observerSession: string | null
    readonly lessons:
      | { readonly status: 'ok'; readonly source: 'dsh-prompt-templates'; readonly right: number; readonly wrong: number; readonly imbalanced: boolean }
      | { readonly status: 'unavailable'; readonly reason: string }
    readonly negationPer100: {
      readonly hits: number
      readonly sampleChars: number
      readonly minSampleChars: number
      readonly density: number
      readonly sufficient: boolean
      readonly exceeded: boolean
    }
  }
  readonly selfCheck: {
    readonly ok: boolean
    readonly breaches: readonly SelfBreach[]
    readonly skippedForLowSample: readonly string[]
  }
}

const MINUTE = 60_000
const round4 = (n: number): number => Number(n.toFixed(4))

function meanMinutes(durationsMs: readonly number[]): number | null {
  const valid = durationsMs.filter(d => typeof d === 'number' && Number.isFinite(d) && d >= 0)
  if (valid.length === 0) return null
  const avgMs = valid.reduce((sum, v) => sum + v, 0) / valid.length
  return round4(avgMs / MINUTE)
}

function measureSelfNegation(texts: readonly string[]): ScorecardReport['selfBalance']['negationPer100'] {
  const joined = texts.slice(0, 5).filter(t => typeof t === 'string').join('\n')
  const sampleChars = [...joined.replace(/\s+/g, '')].length
  let hits = 0
  if (joined !== '') {
    SELF_NEGATION_RE.lastIndex = 0
    while (SELF_NEGATION_RE.exec(joined) !== null) hits++
  }
  const raw = sampleChars === 0 ? 0 : (hits * 100) / sampleChars
  const sufficient = sampleChars >= SELF_MIN_SAMPLE_CHARS
  return {
    hits,
    sampleChars,
    minSampleChars: SELF_MIN_SAMPLE_CHARS,
    density: round4(raw),
    sufficient,
    exceeded: sufficient && raw > SELF_MAX_NEGATION_PER_100,
  }
}

/**
 * Compute the 7-layer assistant self-scorecard and evaluate `SELF` event breaches.
 */
export function evaluateScorecard(
  input: ScorecardInput,
  overrides: Partial<ScorecardThresholds> = {},
): ScorecardReport {
  const thresholds: ScorecardThresholds = { ...DEFAULT_SCORECARD_THRESHOLDS, ...overrides }

  // Layer 1: Results
  const lastReadyMs = input.results.lastReadyAtMs
  const minutesSinceLastReady = lastReadyMs !== null && Number.isFinite(lastReadyMs)
    ? Math.max(0, Math.floor((input.nowMs - lastReadyMs) / MINUTE))
    : null
  const results: ScorecardReport['results'] = {
    status: input.results.readyCount > 0 || minutesSinceLastReady !== null ? 'ok' : 'no-data',
    readyCount: Math.max(0, Math.trunc(input.results.readyCount)),
    minutesSinceLastReady,
  }

  // Layer 2: Owner Burden
  const ownerBurden: ScorecardReport['ownerBurden'] = {
    status: input.ownerBurden.ownerDecisionsCount > 0 || input.ownerBurden.waitingCardsCount > 0 ? 'ok' : 'no-data',
    ownerDecisionsCount: Math.max(0, Math.trunc(input.ownerBurden.ownerDecisionsCount)),
    waitingCardsCount: Math.max(0, Math.trunc(input.ownerBurden.waitingCardsCount)),
    meanHandleMinutes: meanMinutes(input.ownerBurden.ownerHandleDurationsMs),
  }

  // Layer 3: Team Flow
  const teamFlow: ScorecardReport['teamFlow'] = {
    status: input.teamFlow.available ? 'ok' : 'unavailable',
    freeMinutes: Math.max(0, Math.trunc(input.teamFlow.freeMinutes)),
    haltMinutes: Math.max(0, Math.trunc(input.teamFlow.haltMinutes)),
    meanResponseDelayMinutes: meanMinutes(input.teamFlow.responseDelaysMs),
    responseSamples: input.teamFlow.responseDelaysMs.filter(d => Number.isFinite(d) && d >= 0).length,
    pileCount: Math.max(0, Math.trunc(input.teamFlow.pileCount)),
    jamCount: Math.max(0, Math.trunc(input.teamFlow.jamCount)),
    openEventsCount: Math.max(0, Math.trunc(input.teamFlow.openEventsCount)),
  }

  // Layer 4: Interventions
  const byMethod: Record<string, number> = {}
  let totalMoves = 0
  for (const [k, v] of Object.entries(input.interventions.byMethod)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      const n = Math.trunc(v)
      byMethod[k] = n
      totalMoves += n
    }
  }
  const reviewedCount = typeof input.interventions.reviewedCount === 'number' && Number.isFinite(input.interventions.reviewedCount) && input.interventions.reviewedCount >= 0
    ? Math.min(totalMoves, Math.trunc(input.interventions.reviewedCount))
    : null
  const reviewedRatio = reviewedCount !== null && totalMoves > 0 ? round4(reviewedCount / totalMoves) : null
  const adoptedCount = typeof input.interventions.adoptedCount === 'number' && Number.isFinite(input.interventions.adoptedCount) && input.interventions.adoptedCount >= 0
    ? Math.min(totalMoves, Math.trunc(input.interventions.adoptedCount))
    : null
  const adoptionRate = adoptedCount !== null && totalMoves > 0 ? round4(adoptedCount / totalMoves) : null
  const interruptedGoodDirectionCount = typeof input.interventions.interruptedGoodDirectionCount === 'number'
    && Number.isFinite(input.interventions.interruptedGoodDirectionCount)
    && input.interventions.interruptedGoodDirectionCount >= 0
    ? Math.trunc(input.interventions.interruptedGoodDirectionCount)
    : null
  const interventionsStatus: ScorecardReport['interventions']['status'] = totalMoves === 0
    ? (reviewedCount === null && interruptedGoodDirectionCount === null ? 'unavailable' : 'insufficient-data')
    : reviewedCount === null
      ? 'unavailable'
      : totalMoves < thresholds.minReviewSamples
        ? 'insufficient-data'
        : 'ok'
  const interventions: ScorecardReport['interventions'] = {
    status: interventionsStatus,
    totalMoves,
    byMethod,
    reviewedCount,
    reviewedRatio,
    adoptedCount,
    adoptionRate,
    interruptedGoodDirectionCount,
    ...(interventionsStatus === 'unavailable' ? { reason: input.interventions.unavailableReason ?? 'no move-review tracker is wired on this host' } : {}),
  }

  // Layer 5: Decisions
  const decTotal = Math.max(0, Math.trunc(input.decisions.total))
  const overridden = Math.min(decTotal, Math.max(0, Math.trunc(input.decisions.overriddenWithin24h)))
  const overrideRate = decTotal > 0 ? round4(overridden / decTotal) : null
  const repeatedTargetKinds: Record<string, number> = {}
  let repeatedCount = 0
  for (const [kind, count] of Object.entries(input.decisions.byTargetKind)) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 1) {
      const n = Math.trunc(count)
      repeatedTargetKinds[kind] = n
      repeatedCount += n - 1
    }
  }
  const decisions: ScorecardReport['decisions'] = {
    status: decTotal > 0 ? 'ok' : 'no-data',
    total: decTotal,
    overriddenWithin24h: overridden,
    overrideRate,
    repeatedTargetKinds,
    repeatedCount,
  }

  // Layer 6: Claim Accuracy
  const hasAccuracy = input.claimAccuracy !== undefined
    && typeof input.claimAccuracy.falseCompletionCount === 'number'
    && Number.isFinite(input.claimAccuracy.falseCompletionCount)
    && input.claimAccuracy.falseCompletionCount >= 0
  const claimAccuracy: ScorecardReport['claimAccuracy'] = hasAccuracy
    ? {
      status: 'ok',
      checkedCount: typeof input.claimAccuracy!.checkedCount === 'number' && Number.isFinite(input.claimAccuracy!.checkedCount) && input.claimAccuracy!.checkedCount >= 0
        ? Math.trunc(input.claimAccuracy!.checkedCount)
        : null,
      falseCompletionCount: Math.trunc(input.claimAccuracy!.falseCompletionCount!),
    }
    : {
      status: 'unavailable',
      checkedCount: null,
      falseCompletionCount: null,
      reason: input.claimAccuracy?.unavailableReason ?? 'no post-hoc completion-claim verifier is wired on this host',
    }

  // Layer 7: Self Balance
  const rawLessons = input.selfBalance.lessons
  const validLessons = rawLessons !== undefined
    && Number.isInteger(rawLessons.right) && rawLessons.right >= 0
    && Number.isInteger(rawLessons.wrong) && rawLessons.wrong >= 0
  const lessons: ScorecardReport['selfBalance']['lessons'] = validLessons
    ? {
      status: 'ok',
      source: 'dsh-prompt-templates',
      right: rawLessons.right,
      wrong: rawLessons.wrong,
      imbalanced: rawLessons.wrong > rawLessons.right || (rawLessons.right + rawLessons.wrong > 0 && rawLessons.right === 0),
    }
    : { status: 'unavailable', reason: input.selfBalance.lessonsUnavailableReason ?? SELF_LESSONS_UNAVAILABLE }
  const selfBalance: ScorecardReport['selfBalance'] = {
    observerSession: input.selfBalance.observerSession,
    lessons,
    negationPer100: measureSelfNegation(input.selfBalance.recentTexts),
  }

  // SELF threshold evaluation (honest: unavailable or below minimum sample NEVER triggers SELF!)
  const breaches: SelfBreach[] = []
  const skippedForLowSample: string[] = []

  if (reviewedRatio !== null) {
    if (totalMoves < thresholds.minReviewSamples) {
      skippedForLowSample.push(`reviewedRatio (${String(totalMoves)}/${String(thresholds.minReviewSamples)} moves)`)
    } else if (reviewedRatio < thresholds.minReviewedRatio) {
      breaches.push({
        metric: 'reviewedRatio',
        actual: reviewedRatio,
        threshold: thresholds.minReviewedRatio,
        summary: `reviewed ratio ${Math.round(reviewedRatio * 100)}% < ${Math.round(thresholds.minReviewedRatio * 100)}%`,
      })
    }
  }

  if (overrideRate !== null) {
    if (decTotal < thresholds.minDecisionSamples) {
      skippedForLowSample.push(`overrideRate (${String(decTotal)}/${String(thresholds.minDecisionSamples)} decisions)`)
    } else if (overrideRate > thresholds.maxOverrideRate) {
      breaches.push({
        metric: 'overrideRate',
        actual: overrideRate,
        threshold: thresholds.maxOverrideRate,
        summary: `24h owner override rate ${Math.round(overrideRate * 100)}% > ${Math.round(thresholds.maxOverrideRate * 100)}%`,
      })
    }
  }

  if (claimAccuracy.status === 'ok' && claimAccuracy.falseCompletionCount !== null && claimAccuracy.falseCompletionCount > thresholds.maxFalseCompletions) {
    breaches.push({
      metric: 'falseCompletions',
      actual: claimAccuracy.falseCompletionCount,
      threshold: thresholds.maxFalseCompletions,
      summary: `${String(claimAccuracy.falseCompletionCount)} verified false completion claim(s)`,
    })
  }

  if (interruptedGoodDirectionCount !== null && interruptedGoodDirectionCount > thresholds.maxInterruptedGoodDirection) {
    breaches.push({
      metric: 'interruptedGoodDirection',
      actual: interruptedGoodDirectionCount,
      threshold: thresholds.maxInterruptedGoodDirection,
      summary: `${String(interruptedGoodDirectionCount)} interruption(s) of a correct direction`,
    })
  }

  return {
    thresholds,
    results,
    ownerBurden,
    teamFlow,
    interventions,
    decisions,
    claimAccuracy,
    selfBalance,
    selfCheck: {
      ok: breaches.length === 0,
      breaches,
      skippedForLowSample,
    },
  }
}
