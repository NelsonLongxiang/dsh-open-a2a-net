/**
 * #931 R3d (design docs/design/931-team-assistant-remaining-design.md §2.3 B & D): G8 team balance core.
 *
 * Pure metrics over two independent signals for each local seat of a team (router, members, and observer itself; never
 * remote seats or `personal-assistant`):
 * 1. Lesson balance (`lessons`): `right` / `wrong` counts read through the in-host `dsh-prompt-templates` service seam. When
 *    the plugin is absent or exposes no lesson summary, explicitly reports `{ status: 'unavailable', reason }` — never fakes
 *    `0/0` and never triggers `BALANCE`.
 * 2. Negation density (`negationPer100`): non-overlapping matches of `DEFAULT_NEGATION_TERMS_V1` (or a test-injected lexicon)
 *    per 100 non-whitespace characters across the seat's recent `N` (default 5) ticket reports. Samples under `minSampleChars`
 *    (default 100 non-whitespace characters) never trigger a threshold alert.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-balance
 */

export interface NegationTermsSpec {
  readonly version: string
  /** Chinese literal terms matched non-overlapping (longest-first). */
  readonly zh: readonly string[]
  /** English words/phrases matched case-insensitively on word boundaries, non-overlapping (longest-first). */
  readonly en: readonly string[]
}

/** Frozen versioned default negation lexicon (design §2.3 D). */
export const DEFAULT_NEGATION_TERMS_V1: NegationTermsSpec = Object.freeze({
  version: 'v1',
  zh: Object.freeze([
    '不要', '不能', '禁止', '严禁', '别', '勿', '不行', '不可',
    '错误', '不对', '失败', '拒绝', '漏了', '遗漏', '违背', '违反',
  ]),
  en: Object.freeze([
    "don't", 'do not', 'never', 'cannot', "can't", 'must not',
    'wrong', 'failed', 'forbidden', 'missing',
  ]),
})

/** Default recent ticket reports sampled per seat. */
export const DEFAULT_BALANCE_RECENT_REPORTS = 5
/** Default minimum non-whitespace character count before negation density can trigger an alert. */
export const DEFAULT_BALANCE_MIN_SAMPLE_CHARS = 100
/** Default negation density threshold (hits per 100 non-whitespace characters; strictly greater triggers). */
export const DEFAULT_BALANCE_MAX_NEGATION_PER_100 = 2.0
/** Default unavailable reason when `dsh-prompt-templates` is absent or exposes no lesson summary. */
export const DEFAULT_LESSONS_UNAVAILABLE_REASON = 'dsh-prompt-templates gives no lesson summary on this host'

export type LessonBalance =
  | { readonly status: 'ok'; readonly source: 'dsh-prompt-templates'; readonly right: number; readonly wrong: number; readonly imbalanced: boolean }
  | { readonly status: 'unavailable'; readonly reason: string }

export interface NegationBalance {
  readonly lexiconVersion: string
  readonly reportsSampled: number
  readonly hits: number
  readonly sampleChars: number
  readonly minSampleChars: number
  readonly density: number
  readonly threshold: number
  readonly sufficient: boolean
  readonly exceeded: boolean
}

export type SeatBalanceStatus = 'balanced' | 'imbalanced' | 'insufficient-data'
export type SeatBalanceReason = 'lessons' | 'negation'

export interface SeatBalanceInput {
  readonly session: string
  readonly name?: string
  readonly role: 'router' | 'member' | 'observer'
  /** Lesson counts from `dsh-prompt-templates` when available; undefined when plugin is absent/unreadable. */
  readonly lessons?: { readonly right: number; readonly wrong: number }
  /** Optional explicit unavailable reason when `lessons` is undefined. */
  readonly lessonsUnavailableReason?: string
  /** Recent report summaries for this seat (newest first; capped at `recentReports`). */
  readonly recentReports: readonly string[]
}

export interface SeatBalanceReport {
  readonly session: string
  readonly name?: string
  readonly role: 'router' | 'member' | 'observer'
  readonly lessons: LessonBalance
  readonly negationPer100: NegationBalance
  readonly status: SeatBalanceStatus
  readonly reasons: readonly SeatBalanceReason[]
}

export interface BalanceOptions {
  readonly recentReports?: number
  readonly minSampleChars?: number
  readonly maxNegationPer100?: number
  readonly terms?: NegationTermsSpec
}

export interface TeamBalanceView {
  readonly lexiconVersion: string
  readonly recentReportsLimit: number
  readonly minSampleChars: number
  readonly maxNegationPer100: number
  readonly seats: readonly SeatBalanceReport[]
}

const escapeRegex = (literal: string): string => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function compileLexicon(terms: NegationTermsSpec): RegExp | undefined {
  const zhParts = [...new Set(terms.zh.map(s => s.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
  const enParts = [...new Set(terms.en.map(s => s.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(term => `\\b(?:${escapeRegex(term)})\\b`)
  const parts = [...zhParts, ...enParts]
  return parts.length === 0 ? undefined : new RegExp(parts.join('|'), 'gi')
}

const DEFAULT_REGEX = compileLexicon(DEFAULT_NEGATION_TERMS_V1)

/** Count non-whitespace Unicode code points in a text sample. */
export function countNonWhitespaceChars(text: string): number {
  return [...text.replace(/\s+/g, '')].length
}

/**
 * Measure non-overlapping negation term density per 100 non-whitespace characters across one or more report texts.
 * Samples below `minSampleChars` (default 100) NEVER set `exceeded: true`.
 */
export function measureNegationPer100(
  texts: readonly string[],
  options: BalanceOptions = {},
): NegationBalance {
  const limit = options.recentReports ?? DEFAULT_BALANCE_RECENT_REPORTS
  const minSampleChars = options.minSampleChars ?? DEFAULT_BALANCE_MIN_SAMPLE_CHARS
  const threshold = options.maxNegationPer100 ?? DEFAULT_BALANCE_MAX_NEGATION_PER_100
  const terms = options.terms ?? DEFAULT_NEGATION_TERMS_V1
  const sample = texts.slice(0, Math.max(0, limit)).filter(t => typeof t === 'string')
  const joined = sample.join('\n')
  const sampleChars = countNonWhitespaceChars(joined)
  const regex = terms === DEFAULT_NEGATION_TERMS_V1 ? DEFAULT_REGEX : compileLexicon(terms)
  let hits = 0
  if (regex !== undefined && joined !== '') {
    regex.lastIndex = 0
    while (regex.exec(joined) !== null) hits++
  }
  const rawDensity = sampleChars === 0 ? 0 : (hits * 100) / sampleChars
  const density = Number(rawDensity.toFixed(4))
  const sufficient = sampleChars >= minSampleChars
  const exceeded = sufficient && rawDensity > threshold
  return {
    lexiconVersion: terms.version,
    reportsSampled: sample.length,
    hits,
    sampleChars,
    minSampleChars,
    density,
    threshold,
    sufficient,
    exceeded,
  }
}

/**
 * Evaluate lesson balance for one seat. Absent or malformed counts explicitly return `status: 'unavailable'` and never
 * fabricate `0/0` or trigger `imbalanced`.
 */
export function evaluateLessonBalance(
  lessons: { readonly right: number; readonly wrong: number } | undefined,
  unavailableReason?: string,
): LessonBalance {
  if (
    lessons === undefined
    || typeof lessons.right !== 'number' || !Number.isInteger(lessons.right) || lessons.right < 0
    || typeof lessons.wrong !== 'number' || !Number.isInteger(lessons.wrong) || lessons.wrong < 0
  ) {
    return { status: 'unavailable', reason: unavailableReason?.trim() || DEFAULT_LESSONS_UNAVAILABLE_REASON }
  }
  const total = lessons.right + lessons.wrong
  const imbalanced = lessons.wrong > lessons.right || (total > 0 && lessons.right === 0)
  return { status: 'ok', source: 'dsh-prompt-templates', right: lessons.right, wrong: lessons.wrong, imbalanced }
}

/** Evaluate full G8 balance for one local seat. */
export function evaluateSeatBalance(input: SeatBalanceInput, options: BalanceOptions = {}): SeatBalanceReport {
  const lessons = evaluateLessonBalance(input.lessons, input.lessonsUnavailableReason)
  const negationPer100 = measureNegationPer100(input.recentReports, options)
  const reasons: SeatBalanceReason[] = []
  if (lessons.status === 'ok' && lessons.imbalanced) reasons.push('lessons')
  if (negationPer100.exceeded) reasons.push('negation')
  const status: SeatBalanceStatus = reasons.length > 0
    ? 'imbalanced'
    : lessons.status === 'unavailable' && !negationPer100.sufficient
      ? 'insufficient-data'
      : 'balanced'
  return {
    session: input.session,
    ...(input.name !== undefined ? { name: input.name } : {}),
    role: input.role,
    lessons,
    negationPer100,
    status,
    reasons,
  }
}

/** Evaluate G8 balance across all local seats of a team. */
export function evaluateTeamBalance(inputs: readonly SeatBalanceInput[], options: BalanceOptions = {}): TeamBalanceView {
  const terms = options.terms ?? DEFAULT_NEGATION_TERMS_V1
  const recentReportsLimit = options.recentReports ?? DEFAULT_BALANCE_RECENT_REPORTS
  const minSampleChars = options.minSampleChars ?? DEFAULT_BALANCE_MIN_SAMPLE_CHARS
  const maxNegationPer100 = options.maxNegationPer100 ?? DEFAULT_BALANCE_MAX_NEGATION_PER_100
  return {
    lexiconVersion: terms.version,
    recentReportsLimit,
    minSampleChars,
    maxNegationPer100,
    seats: inputs.map(input => evaluateSeatBalance(input, options)),
  }
}
