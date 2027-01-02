import { type StoredCard } from './decisions.ts';
import type { TicketInput } from '../upstream/dsh-superagent/src/core/index.ts';
import { type PeerChannelTarget } from './peer-channel.ts';
export declare const OBSERVER_DECISION_WINDOW_MS: number;
export declare const OBSERVER_QUOTA_WINDOW_MS = 3600000;
export interface ObserverDecisionRule {
    readonly maxLevel: 'P1' | 'P2' | 'P3';
    readonly perHour: number;
    readonly armedAt?: string;
}
/** Server-owned binding from a card version to the only effects it permits. */
export type ObserverDecisionTarget = {
    readonly kind: 'router-receipt';
    readonly session: string;
} | {
    readonly kind: 'observer-receipt';
    readonly session: string;
    readonly seatId: string;
} | {
    readonly kind: 'ticket-answer';
    readonly ticketId: string;
    readonly questionVersion: string;
    readonly member: string;
} | {
    readonly kind: 'credential-ack';
    readonly supervised: string;
    readonly optionIndex: number;
    readonly preview: string;
} | PeerChannelTarget;
export interface ObserverCardBinding {
    readonly generation: string;
    readonly createdAt: string;
    readonly proposer: string;
    readonly target: ObserverDecisionTarget;
}
export interface ObserverDecision {
    readonly id: string;
    readonly teamId: string;
    readonly cardId: string;
    readonly generation: string;
    readonly human: false;
    readonly role?: 'observer' | 'approver';
    readonly session: string;
    readonly name: string;
    readonly at: string;
    readonly option: number;
    readonly reason: string;
    readonly level: StoredCard['level'];
    readonly target: ObserverDecisionTarget;
    readonly state: 'pending' | 'attempting' | 'applied' | 'failed' | 'unknown';
    readonly correction?: {
        readonly at: string;
        readonly option: number;
        readonly reason: string;
    };
    readonly credentialControl?: {
        readonly at: string;
        readonly option: number;
    };
}
/** Host-owned structured metadata on the upstream engine's existing non-authorizing note. */
interface ObserverAnswerNote extends Extract<TicketInput, {
    kind: 'note';
}> {
    readonly author: 'observer';
    readonly observerDecision: Pick<ObserverDecision, 'teamId' | 'cardId' | 'generation' | 'session' | 'human' | 'option' | 'level'> & {
        readonly questionVersion: string;
    };
}
export declare function observerAnswerNote(decision: ObserverDecision, questionVersion: string): ObserverAnswerNote;
export declare function isObserverAnswerReceipt(input: TicketInput, decision: ObserverDecision, questionVersion: string): boolean;
/** Reject malformed observer records before any quota or execution calculation. */
export declare function validObserverCardState(card: StoredCard): boolean;
/** Null disables. The caller supplies configuration only; the host owns the stamp. */
export declare function parseObserverDecisionRule(raw: unknown): ObserverDecisionRule | undefined | string;
export declare function armObserverDecisionRule(previous: ObserverDecisionRule | undefined, next: ObserverDecisionRule | undefined, now: string): ObserverDecisionRule | undefined;
export interface ObserverDecisionCheck {
    readonly observer: boolean;
    readonly approver?: boolean;
    readonly identityKnown?: boolean;
    readonly sameSeat?: boolean;
    readonly session: string;
    readonly paused: boolean;
    readonly rule?: ObserverDecisionRule;
    readonly now: number;
    readonly used: number;
    readonly pending: boolean;
    readonly targetAvailable: boolean;
}
/** A single check shared by the view, the commit and recovery before any attempt. */
export declare function observerRefusal(card: StoredCard, check: ObserverDecisionCheck, recovering?: boolean): string | undefined;
export declare function observerOptions(card: StoredCard): Array<{
    index: number;
    text: string;
}>;
/** Excluded cards return metadata only. In particular outbound text may be embedded in question. */
export declare function observerCardView(card: StoredCard, why: string | undefined): {
    why?: string | undefined;
    eligible: boolean;
    createdAt?: string | undefined;
    cardId: string;
    source: "health" | "outbound" | "assistant" | "sender" | "router" | "observer" | "ticket" | "tool" | "blueprint" | "peer-channel" | "staffing";
    level: import("./decisions.ts").DecisionLevel;
} | {
    preview?: string | undefined;
    ticketId?: string | undefined;
    generation: string;
    question: string;
    options: {
        index: number;
        text: string;
    }[];
    why?: string | undefined;
    eligible: boolean;
    createdAt?: string | undefined;
    cardId: string;
    source: "health" | "outbound" | "assistant" | "sender" | "router" | "observer" | "ticket" | "tool" | "blueprint" | "peer-channel" | "staffing";
    level: import("./decisions.ts").DecisionLevel;
};
export {};
