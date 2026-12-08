/**
 * dsh-prompt-templates#140: the scores a member's own deliveries got flow back to it on its next assignment card.
 * Only the member's own, already-scored deliveries; the newest ${RECENT_SCORE_COUNT}; no team score, no weights.
 */
import type { DeliverableRow } from './deliverables.ts'

export const RECENT_SCORE_COUNT = 3
export const RECENT_SCORE_REASON_CAP = 120
export const RECENT_SCORE_SECTION_CAP = 600
/** The owner's settled reading of the scale, shown with every score so that an honest "not met" report never loses. */
export const RECENT_SCORE_POLICY = '口径：交付正确、如实报未达标的件按 4 分；3 分只给交付本身有缺陷的件。'

/** Who scored, as far as the ledger can tell. A browser score is not proof that the owner scored it themselves. */
export function scorerKind(scoredBy: string | undefined): 'delegate' | 'browser' | 'other' {
  if (scoredBy === undefined) return 'other'
  if (scoredBy.startsWith('delegate:')) return 'delegate'
  return scoredBy === 'browser-owner' ? 'browser' : 'other'
}

const SCORER_LABEL = { delegate: 'scored with a delegate token', browser: 'browser score (not proof the owner scored it in person)', other: 'scorer unknown' } as const

/** The first `cap` characters of a reason on one line; its opening (e.g. a 「总调度代评…非属主亲评」 prefix) is kept. */
export function clipReason(reason: string, cap = RECENT_SCORE_REASON_CAP): string {
  const flat = [...reason.replace(/\s+/g, ' ').trim()]
  return flat.length <= cap ? flat.join('') : flat.slice(0, cap).join('') + '…'
}

/**
 * The note lines for one member: empty when it has no scored delivery, so the card stays byte for byte as before.
 * @param rows - delivery ledger rows (any session; only `session`'s are used).
 * @param session - the member the card goes to.
 * @param idOf - how a delivery is named to the member (the id the owner sees).
 */
export function recentScoreNotes(rows: readonly DeliverableRow[], session: string, idOf: (row: DeliverableRow) => string = row => row.deliverableId): string[] {
  const scored = rows
    .filter(row => row.memberSession === session)
    .filter(row => row.disposition !== 'skip' && row.ownerScore !== undefined && row.scoredAt !== undefined)
    .sort((a, b) => b.scoredAt!.localeCompare(a.scoredAt!) || b.at.localeCompare(a.at))
    .slice(0, RECENT_SCORE_COUNT)
  if (scored.length === 0) return []
  const head = 'recent scores on your own deliveries (newest first):'
  const item = (row: DeliverableRow): string => {
    const reason = row.ownerReason === undefined || row.ownerReason.trim() === '' ? '' : `; reason: ${clipReason(row.ownerReason)}`
    return `- ${idOf(row)}: ${String(row.ownerScore)}/5, ${SCORER_LABEL[scorerKind(row.scoredBy)]}, rework ${String(row.rework)}${reason}`
  }
  // Keep the whole section within the cap: drop the oldest items first; one item that is still too long is cut.
  for (let n = scored.length; n >= 1; n--) {
    const lines = [head, ...scored.slice(0, n).map(item), RECENT_SCORE_POLICY]
    if ([...lines.join('\n')].length <= RECENT_SCORE_SECTION_CAP) return lines
  }
  const room = RECENT_SCORE_SECTION_CAP - [...head].length - [...RECENT_SCORE_POLICY].length - 2
  return [head, [...item(scored[0]!)].slice(0, Math.max(0, room - 1)).join('') + '…', RECENT_SCORE_POLICY]
}
