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
export const DEFAULT_SCORECARD_THRESHOLDS = Object.freeze({
    minReviewedRatio: 0.8,
    minReviewSamples: 5,
    maxOverrideRate: 0.2,
    minDecisionSamples: 5,
    maxFalseCompletions: 0,
    maxInterruptedGoodDirection: 0,
});
const DEFAULT_NEGATION_ZH = [
    '不要', '不能', '禁止', '严禁', '别', '勿', '不行', '不可',
    '错误', '不对', '失败', '拒绝', '漏了', '遗漏', '违背', '违反',
];
const DEFAULT_NEGATION_EN = [
    "don't", 'do not', 'never', 'cannot', "can't", 'must not',
    'wrong', 'failed', 'forbidden', 'missing',
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SELF_NEGATION_RE = new RegExp([
    ...[...DEFAULT_NEGATION_ZH].sort((a, b) => b.length - a.length).map(escapeRe),
    ...[...DEFAULT_NEGATION_EN].sort((a, b) => b.length - a.length).map(t => `\\b(?:${escapeRe(t)})\\b`),
].join('|'), 'gi');
const SELF_MIN_SAMPLE_CHARS = 100;
const SELF_MAX_NEGATION_PER_100 = 2.0;
const SELF_LESSONS_UNAVAILABLE = 'dsh-prompt-templates gives no lesson summary on this host';
const MINUTE = 60_000;
const round4 = (n) => Number(n.toFixed(4));
function meanMinutes(durationsMs) {
    const valid = durationsMs.filter(d => typeof d === 'number' && Number.isFinite(d) && d >= 0);
    if (valid.length === 0)
        return null;
    const avgMs = valid.reduce((sum, v) => sum + v, 0) / valid.length;
    return round4(avgMs / MINUTE);
}
function measureSelfNegation(texts) {
    const joined = texts.slice(0, 5).filter(t => typeof t === 'string').join('\n');
    const sampleChars = [...joined.replace(/\s+/g, '')].length;
    let hits = 0;
    if (joined !== '') {
        SELF_NEGATION_RE.lastIndex = 0;
        while (SELF_NEGATION_RE.exec(joined) !== null)
            hits++;
    }
    const raw = sampleChars === 0 ? 0 : (hits * 100) / sampleChars;
    const sufficient = sampleChars >= SELF_MIN_SAMPLE_CHARS;
    return {
        hits,
        sampleChars,
        minSampleChars: SELF_MIN_SAMPLE_CHARS,
        density: round4(raw),
        sufficient,
        exceeded: sufficient && raw > SELF_MAX_NEGATION_PER_100,
    };
}
/**
 * Compute the 7-layer assistant self-scorecard and evaluate `SELF` event breaches.
 */
export function evaluateScorecard(input, overrides = {}) {
    const thresholds = { ...DEFAULT_SCORECARD_THRESHOLDS, ...overrides };
    // Layer 1: Results
    const lastReadyMs = input.results.lastReadyAtMs;
    const minutesSinceLastReady = lastReadyMs !== null && Number.isFinite(lastReadyMs)
        ? Math.max(0, Math.floor((input.nowMs - lastReadyMs) / MINUTE))
        : null;
    const results = {
        status: input.results.readyCount > 0 || minutesSinceLastReady !== null ? 'ok' : 'no-data',
        readyCount: Math.max(0, Math.trunc(input.results.readyCount)),
        minutesSinceLastReady,
    };
    // Layer 2: Owner Burden
    const ownerBurden = {
        status: input.ownerBurden.ownerDecisionsCount > 0 || input.ownerBurden.waitingCardsCount > 0 ? 'ok' : 'no-data',
        ownerDecisionsCount: Math.max(0, Math.trunc(input.ownerBurden.ownerDecisionsCount)),
        waitingCardsCount: Math.max(0, Math.trunc(input.ownerBurden.waitingCardsCount)),
        meanHandleMinutes: meanMinutes(input.ownerBurden.ownerHandleDurationsMs),
    };
    // Layer 3: Team Flow
    const teamFlow = {
        status: input.teamFlow.available ? 'ok' : 'unavailable',
        freeMinutes: Math.max(0, Math.trunc(input.teamFlow.freeMinutes)),
        haltMinutes: Math.max(0, Math.trunc(input.teamFlow.haltMinutes)),
        meanResponseDelayMinutes: meanMinutes(input.teamFlow.responseDelaysMs),
        responseSamples: input.teamFlow.responseDelaysMs.filter(d => Number.isFinite(d) && d >= 0).length,
        pileCount: Math.max(0, Math.trunc(input.teamFlow.pileCount)),
        jamCount: Math.max(0, Math.trunc(input.teamFlow.jamCount)),
        openEventsCount: Math.max(0, Math.trunc(input.teamFlow.openEventsCount)),
    };
    // Layer 4: Interventions
    const byMethod = {};
    let totalMoves = 0;
    for (const [k, v] of Object.entries(input.interventions.byMethod)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            const n = Math.trunc(v);
            byMethod[k] = n;
            totalMoves += n;
        }
    }
    const reviewedCount = typeof input.interventions.reviewedCount === 'number' && Number.isFinite(input.interventions.reviewedCount) && input.interventions.reviewedCount >= 0
        ? Math.min(totalMoves, Math.trunc(input.interventions.reviewedCount))
        : null;
    const reviewedRatio = reviewedCount !== null && totalMoves > 0 ? round4(reviewedCount / totalMoves) : null;
    const adoptedCount = typeof input.interventions.adoptedCount === 'number' && Number.isFinite(input.interventions.adoptedCount) && input.interventions.adoptedCount >= 0
        ? Math.min(totalMoves, Math.trunc(input.interventions.adoptedCount))
        : null;
    const adoptionRate = adoptedCount !== null && totalMoves > 0 ? round4(adoptedCount / totalMoves) : null;
    const interruptedGoodDirectionCount = typeof input.interventions.interruptedGoodDirectionCount === 'number'
        && Number.isFinite(input.interventions.interruptedGoodDirectionCount)
        && input.interventions.interruptedGoodDirectionCount >= 0
        ? Math.trunc(input.interventions.interruptedGoodDirectionCount)
        : null;
    const interventionsStatus = totalMoves === 0
        ? (reviewedCount === null && interruptedGoodDirectionCount === null ? 'unavailable' : 'insufficient-data')
        : reviewedCount === null
            ? 'unavailable'
            : totalMoves < thresholds.minReviewSamples
                ? 'insufficient-data'
                : 'ok';
    const interventions = {
        status: interventionsStatus,
        totalMoves,
        byMethod,
        reviewedCount,
        reviewedRatio,
        adoptedCount,
        adoptionRate,
        interruptedGoodDirectionCount,
        ...(interventionsStatus === 'unavailable' ? { reason: input.interventions.unavailableReason ?? 'no move-review tracker is wired on this host' } : {}),
    };
    // Layer 5: Decisions
    const decTotal = Math.max(0, Math.trunc(input.decisions.total));
    const overridden = Math.min(decTotal, Math.max(0, Math.trunc(input.decisions.overriddenWithin24h)));
    const overrideRate = decTotal > 0 ? round4(overridden / decTotal) : null;
    const repeatedTargetKinds = {};
    let repeatedCount = 0;
    for (const [kind, count] of Object.entries(input.decisions.byTargetKind)) {
        if (typeof count === 'number' && Number.isFinite(count) && count > 1) {
            const n = Math.trunc(count);
            repeatedTargetKinds[kind] = n;
            repeatedCount += n - 1;
        }
    }
    const decisions = {
        status: decTotal > 0 ? 'ok' : 'no-data',
        total: decTotal,
        overriddenWithin24h: overridden,
        overrideRate,
        repeatedTargetKinds,
        repeatedCount,
    };
    // Layer 6: Claim Accuracy
    const hasAccuracy = input.claimAccuracy !== undefined
        && typeof input.claimAccuracy.falseCompletionCount === 'number'
        && Number.isFinite(input.claimAccuracy.falseCompletionCount)
        && input.claimAccuracy.falseCompletionCount >= 0;
    const claimAccuracy = hasAccuracy
        ? {
            status: 'ok',
            checkedCount: typeof input.claimAccuracy.checkedCount === 'number' && Number.isFinite(input.claimAccuracy.checkedCount) && input.claimAccuracy.checkedCount >= 0
                ? Math.trunc(input.claimAccuracy.checkedCount)
                : null,
            falseCompletionCount: Math.trunc(input.claimAccuracy.falseCompletionCount),
        }
        : {
            status: 'unavailable',
            checkedCount: null,
            falseCompletionCount: null,
            reason: input.claimAccuracy?.unavailableReason ?? 'no post-hoc completion-claim verifier is wired on this host',
        };
    // Layer 7: Self Balance
    const rawLessons = input.selfBalance.lessons;
    const validLessons = rawLessons !== undefined
        && Number.isInteger(rawLessons.right) && rawLessons.right >= 0
        && Number.isInteger(rawLessons.wrong) && rawLessons.wrong >= 0;
    const lessons = validLessons
        ? {
            status: 'ok',
            source: 'dsh-prompt-templates',
            right: rawLessons.right,
            wrong: rawLessons.wrong,
            imbalanced: rawLessons.wrong > rawLessons.right || (rawLessons.right + rawLessons.wrong > 0 && rawLessons.right === 0),
        }
        : { status: 'unavailable', reason: input.selfBalance.lessonsUnavailableReason ?? SELF_LESSONS_UNAVAILABLE };
    const selfBalance = {
        observerSession: input.selfBalance.observerSession,
        lessons,
        negationPer100: measureSelfNegation(input.selfBalance.recentTexts),
    };
    // SELF threshold evaluation (honest: unavailable or below minimum sample NEVER triggers SELF!)
    const breaches = [];
    const skippedForLowSample = [];
    if (reviewedRatio !== null) {
        if (totalMoves < thresholds.minReviewSamples) {
            skippedForLowSample.push(`reviewedRatio (${String(totalMoves)}/${String(thresholds.minReviewSamples)} moves)`);
        }
        else if (reviewedRatio < thresholds.minReviewedRatio) {
            breaches.push({
                metric: 'reviewedRatio',
                actual: reviewedRatio,
                threshold: thresholds.minReviewedRatio,
                summary: `reviewed ratio ${Math.round(reviewedRatio * 100)}% < ${Math.round(thresholds.minReviewedRatio * 100)}%`,
            });
        }
    }
    if (overrideRate !== null) {
        if (decTotal < thresholds.minDecisionSamples) {
            skippedForLowSample.push(`overrideRate (${String(decTotal)}/${String(thresholds.minDecisionSamples)} decisions)`);
        }
        else if (overrideRate > thresholds.maxOverrideRate) {
            breaches.push({
                metric: 'overrideRate',
                actual: overrideRate,
                threshold: thresholds.maxOverrideRate,
                summary: `24h owner override rate ${Math.round(overrideRate * 100)}% > ${Math.round(thresholds.maxOverrideRate * 100)}%`,
            });
        }
    }
    if (claimAccuracy.status === 'ok' && claimAccuracy.falseCompletionCount !== null && claimAccuracy.falseCompletionCount > thresholds.maxFalseCompletions) {
        breaches.push({
            metric: 'falseCompletions',
            actual: claimAccuracy.falseCompletionCount,
            threshold: thresholds.maxFalseCompletions,
            summary: `${String(claimAccuracy.falseCompletionCount)} verified false completion claim(s)`,
        });
    }
    if (interruptedGoodDirectionCount !== null && interruptedGoodDirectionCount > thresholds.maxInterruptedGoodDirection) {
        breaches.push({
            metric: 'interruptedGoodDirection',
            actual: interruptedGoodDirectionCount,
            threshold: thresholds.maxInterruptedGoodDirection,
            summary: `${String(interruptedGoodDirectionCount)} interruption(s) of a correct direction`,
        });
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
    };
}
