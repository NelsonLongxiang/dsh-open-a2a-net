/**
 * #903 Slice (5): node-local read-only plan view (`GET /__dsh_a2a/superagent/builder?view=plan&id=<planId>`).
 *
 * A plan id is a correlation label, never a permission. Unlike `view=inventory` (which lists only the newest 20
 * blueprints and exposes no threads), this view filters ALL blueprints and request threads held by this node for one
 * plan id in a single read-only pass, returning bounded summary fields only (no ops, diff, request text, or credentials).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/builder-plan
 */
import { evaluateBlueprintValidity, } from "./builder-requests.js";
export const BUILDER_PLAN_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const cleanOneLine = (text, max) => (text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, max);
export function isValidBuilderPlanId(raw) {
    return BUILDER_PLAN_ID_RE.test(raw);
}
/** Build the bounded read-only plan summary for one node. Writes nothing and leaks no ops, diff, or message bodies. */
export function buildPlanView(input) {
    const blueprints = [];
    const blueprintsByThread = new Map();
    for (const entry of input.entries) {
        const thread = input.boundThreadForBlueprint(entry.id, entry.by.session);
        if (thread === undefined || thread.plan !== input.planId)
            continue;
        const review = input.reviewOf(entry.id);
        const validity = evaluateBlueprintValidity(entry, input.ruleRevision, input.nowMs);
        const card = input.cardOf?.(entry.id);
        blueprints.push({
            id: entry.id,
            state: entry.state,
            sha256: entry.hash.slice(0, 12),
            summary: cleanOneLine(entry.summary, 120),
            at: entry.at,
            review: review === undefined ? null : { verdict: review.verdict, stale: review.sha256 !== entry.hash },
            valid: validity.valid,
            thread: thread.id,
            ...(card !== undefined ? { card: { card: card.card, state: card.state } } : {}),
        });
        const ids = blueprintsByThread.get(thread.id);
        if (ids !== undefined)
            ids.push(entry.id);
        else
            blueprintsByThread.set(thread.id, [entry.id]);
    }
    const threads = [];
    for (const thread of input.threads) {
        if (thread.plan !== input.planId)
            continue;
        const ids = blueprintsByThread.get(thread.id) ?? [];
        threads.push({
            id: thread.id,
            builder: thread.builder,
            scene: cleanOneLine(thread.scene, 120),
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            turns: thread.messages.length,
            blueprints: ids,
            awaitingDraft: ids.length === 0,
        });
    }
    return {
        id: input.planId,
        totalEntries: input.entries.length,
        blueprints,
        threads,
    };
}
