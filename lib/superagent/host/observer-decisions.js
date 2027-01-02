import { needsInput, offersUnbind, ticketCardId } from "./decisions.js";
import { PEER_CHANNEL_APPROVE, PEER_CHANNEL_DECLINE, validPeerTarget } from "./peer-channel.js";
const LEVEL = { P0: 0, P1: 1, P2: 2, P3: 3 };
export const OBSERVER_DECISION_WINDOW_MS = 24 * 3_600_000;
export const OBSERVER_QUOTA_WINDOW_MS = 3_600_000;
export function observerAnswerNote(decision, questionVersion) {
    return { id: decision.id, kind: 'note', at: decision.at, text: '[观察者代决答复] ' + decision.id, author: 'observer',
        observerDecision: { teamId: decision.teamId, cardId: decision.cardId, generation: decision.generation,
            session: decision.session, human: false, option: decision.option, level: decision.level, questionVersion },
    };
}
export function isObserverAnswerReceipt(input, decision, questionVersion) {
    if (input.kind !== 'note' || input.id !== decision.id || input.at !== decision.at || !('observerDecision' in input))
        return false;
    const metadata = input.observerDecision;
    return metadata?.teamId === decision.teamId && metadata.cardId === decision.cardId && metadata.generation === decision.generation
        && metadata.session === decision.session && metadata.human === false && metadata.option === decision.option
        && metadata.level === decision.level && metadata.questionVersion === questionVersion;
}
/** Reject malformed observer records before any quota or execution calculation. */
export function validObserverCardState(card) {
    const binding = card.observerBinding;
    const decision = card.observerDecision;
    if (binding === undefined)
        return card.source !== 'peer-channel' && decision === undefined;
    if (binding === null || typeof binding !== 'object' || typeof binding.generation !== 'string' || typeof binding.proposer !== 'string'
        || !Number.isFinite(Date.parse(binding.createdAt)) || !Array.isArray(card.options))
        return false;
    const target = binding.target;
    if (target === null || typeof target !== 'object')
        return false;
    if (target.kind === 'router-receipt') {
        if (card.source !== 'router' || typeof target.session !== 'string' || binding.proposer !== target.session)
            return false;
    }
    else if (target.kind === 'observer-receipt') {
        if (card.source !== 'observer' || typeof target.session !== 'string' || !target.session || card.by !== target.session || binding.proposer !== target.session || typeof target.seatId !== 'string' || !/^seat-[0-9a-f]{8}$/.test(target.seatId))
            return false;
    }
    else if (target.kind === 'ticket-answer') {
        if (card.source !== 'ticket' || typeof target.ticketId !== 'string' || card.ticketId !== target.ticketId || typeof target.questionVersion !== 'string' || typeof target.member !== 'string')
            return false;
    }
    else if (target.kind === 'credential-ack') {
        if (card.source !== 'health' || typeof target.supervised !== 'string' || typeof target.preview !== 'string' || !Number.isInteger(target.optionIndex) || card.options[target.optionIndex] !== '知道了')
            return false;
    }
    else if (target.kind === 'peer-channel') {
        if (!validPeerTarget(target) || card.source !== 'peer-channel' || card.level !== 'P1' || card.by !== target.sender || binding.proposer !== target.sender ||
            card.options.length !== 2 || card.options[0] !== PEER_CHANNEL_APPROVE || card.options[1] !== PEER_CHANNEL_DECLINE || card.recommended !== PEER_CHANNEL_APPROVE || needsInput(card) || card.files?.length)
            return false;
    }
    else
        return false;
    if (decision === undefined)
        return true;
    // A repeated ticket question archives its previous row under the decision ID without changing the original card ID.
    if (target.kind === 'ticket-answer' && typeof card.question !== 'string')
        return false;
    const originalCardId = target.kind === 'ticket-answer' ? ticketCardId(target.ticketId, card.question) : card.id;
    const decisionId = 'observer-' + binding.generation;
    return decision !== null && typeof decision === 'object' && decision.generation === binding.generation
        && decision.id === decisionId && typeof decision.teamId === 'string' && decision.cardId === originalCardId
        && (card.id === originalCardId || target.kind === 'ticket-answer' && card.id === decisionId)
        && Object.hasOwn(LEVEL, decision.level) && decision.level !== 'P0' && decision.level === card.level
        && (decision.role === undefined || decision.role === 'observer' || decision.role === 'approver')
        && (target.kind !== 'observer-receipt' || decision.role === 'approver')
        && decision.human === false && typeof decision.session === 'string' && typeof decision.reason === 'string'
        && typeof decision.name === 'string' && Number.isFinite(Date.parse(decision.at))
        && Number.isInteger(decision.option) && typeof card.options[decision.option] === 'string'
        && JSON.stringify(decision.target) === JSON.stringify(target)
        && ['pending', 'attempting', 'applied', 'failed', 'unknown'].includes(decision.state)
        && card.decided?.by === 'observer' && card.decided.option === decision.option && card.decided.at === decision.at;
}
/** Null disables. The caller supplies configuration only; the host owns the stamp. */
export function parseObserverDecisionRule(raw) {
    if (raw === null)
        return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw))
        return 'observerDecides must be an object or null';
    const { maxLevel, perHour = 10 } = raw;
    if (maxLevel !== 'P1' && maxLevel !== 'P2' && maxLevel !== 'P3')
        return 'observerDecides.maxLevel must be P1, P2 or P3';
    if (typeof perHour !== 'number' || !Number.isInteger(perHour) || perHour < 1 || perHour > 60)
        return 'observerDecides.perHour must be a whole number from 1 to 60';
    return { maxLevel, perHour };
}
export function armObserverDecisionRule(previous, next, now) {
    if (next === undefined)
        return undefined;
    const expands = previous === undefined || previous.armedAt === undefined || LEVEL[next.maxLevel] < LEVEL[previous.maxLevel] || next.perHour > previous.perHour;
    return { maxLevel: next.maxLevel, perHour: next.perHour, armedAt: expands ? now : previous.armedAt };
}
/** A single check shared by the view, the commit and recovery before any attempt. */
export function observerRefusal(card, check, recovering = false) {
    if (card.observerBinding?.target.kind === 'observer-receipt') {
        if (!check.approver)
            return 'not-approver';
        if (!check.identityKnown)
            return 'identity';
    }
    else if (!check.observer)
        return 'not-observer';
    if (check.paused)
        return 'paused';
    const rule = check.rule;
    if (rule?.armedAt === undefined)
        return 'off';
    if (!recovering && (card.decided !== undefined || card.autoApproved !== undefined || !check.pending))
        return 'stale';
    const binding = card.observerBinding;
    if (binding === undefined)
        return 'source';
    const armed = Date.parse(rule.armedAt), created = Date.parse(binding.createdAt);
    if (!Number.isFinite(check.now) || !Number.isFinite(armed) || !Number.isFinite(created) || armed > check.now || created > check.now || created <= armed)
        return 'card-age';
    if (card.level === 'P0' || LEVEL[card.level] === undefined || LEVEL[card.level] < LEVEL[rule.maxLevel])
        return 'level';
    if (needsInput(card))
        return 'needs-input';
    if (offersUnbind(card))
        return 'owner-only';
    if (check.sameSeat === true || binding.proposer === check.session || (binding.target.kind === 'credential-ack' && binding.target.supervised === check.session) ||
        (binding.target.kind === 'peer-channel' && binding.target.recipient === check.session))
        return 'own';
    if (!check.targetAvailable)
        return 'target';
    if (!recovering && check.used >= rule.perHour)
        return 'cap';
    return undefined;
}
export function observerOptions(card) {
    const target = card.observerBinding?.target;
    if (target === undefined)
        return [];
    return card.options.flatMap((text, index) => target.kind !== 'credential-ack' || target.optionIndex === index ? [{ index, text }] : []);
}
/** Excluded cards return metadata only. In particular outbound text may be embedded in question. */
export function observerCardView(card, why) {
    const binding = card.observerBinding;
    const meta = { cardId: card.id, source: card.source, level: card.level, ...(binding === undefined ? {} : { createdAt: binding.createdAt }), eligible: why === undefined, ...(why === undefined ? {} : { why }) };
    if (why !== undefined || binding === undefined)
        return meta;
    const target = binding.target;
    return { ...meta, generation: binding.generation, question: card.question, options: observerOptions(card),
        ...(target.kind === 'ticket-answer' ? { ticketId: target.ticketId } : {}),
        ...(target.kind === 'credential-ack' ? { preview: target.preview } : {}),
    };
}
