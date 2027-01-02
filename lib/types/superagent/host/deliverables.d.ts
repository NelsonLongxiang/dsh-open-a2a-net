import { type DeliverableDisposition } from './owner-proof.ts';
export interface DeliverableInput {
    result: string;
    to: string;
}
export interface DeliverableRow {
    deliverableId: string;
    ticketIds: string[];
    team: string | null;
    memberSession: string;
    seatId: string | null;
    window: {
        start: string;
        end: string;
    };
    at: string;
    result: string;
    to: string;
    /** Lifecycle window is not a single member's token attribution interval. */
    windowScope?: 'delivery-lifecycle';
    memberWindow?: {
        start: string;
        end: string;
    } | null;
    metadata?: {
        team: 'canvas-address' | 'unknown';
        seat: 'stable-seat' | 'unknown';
        memberWindow: 'assignment' | 'unsupported';
        lifecycleWindow?: 'root-assignment' | 'ticket-created-at';
    };
    ownerScore?: number;
    disposition?: DeliverableDisposition;
    ownerReason?: string;
    feedback?: string;
    rework: number;
    scoredAt?: string;
    scoredBy?: string;
    skippedAt?: string;
    skippedBy?: string;
}
export interface ReadyDelivery {
    deliverableId: string;
    ticketIds: string[];
    team: string | null;
    memberSession: string;
    seatId: string | null;
    start: string;
    at: string;
    assignmentId: string;
    reportingTicket: string;
    memberStart?: string | null;
    lifecycleSource?: 'root-assignment' | 'ticket-created-at';
    input: DeliverableInput;
    reworkEvents: string[];
}
export interface PendingDelivery extends ReadyDelivery {
    intentId: string;
}
/** A router submission is not an executor report or a member attribution contract. */
export interface DeliveryIntegration {
    intentId: string;
    root: string;
    children: string[];
    declarations: PendingDelivery[];
    by: string;
    at: string;
    input: DeliverableInput;
    text: string;
    splitVersion: string;
    /** The group has left the pending declarations: into the root's row, or, for parts of several members, into this record until R5 (#1550). */
    projected?: true;
}
/** At most this many final-delivery declarations wait in the ledger; `prepare` refuses the next one. */
export declare const PENDING_DELIVERY_LIMIT = 100;
/** #1542: `prepare` refuses a declaration past PENDING_DELIVERY_LIMIT with this, so a full ledger is told from a broken one. */
export declare class DeliveryLedgerFull extends Error {
}
export declare function parseDeliverable(value: unknown): DeliverableInput | undefined;
export declare class DeliverableBook {
    private readonly path;
    private readonly now;
    private readonly scope;
    private data;
    private readable;
    private readonly blockedIntegrations;
    private readonly unpublishedIntegrations;
    constructor(path: string, now?: () => string, scope?: string);
    get ready(): boolean;
    private persist;
    private visible;
    list(): DeliverableRow[];
    forSession(session: string): DeliverableRow[];
    /** Diagnostics reveal conflicts without projecting any unconfirmed row as a scored delivery. */
    conflicts(): Array<{
        deliverableId: string;
        code: 'declaration-conflict';
    }>;
    private declarationConflict;
    /** #1550: the record of parts of several members whose integrated result went out: it keeps their declarations until R5. */
    private held;
    hasPendingTicket(ticket: string): boolean;
    forTicket(ticket: string): DeliverableRow[];
    resolve(id: string, label?: string): DeliverableRow | undefined;
    pendingFor(root: string): PendingDelivery[];
    integrations(): DeliveryIntegration[];
    /** Private projection for the host exact witnessed result-send path, never a public lookup. */
    integrationArtifact(root: string): DeliverableRow | undefined;
    integration(root: string): DeliveryIntegration | undefined;
    prepareIntegration(value: Omit<DeliveryIntegration, 'intentId' | 'projected'>): DeliveryIntegration;
    /** #1510 item 3: whether the host checked this root's projected integration and saw it delivered while the root was there. */
    wasPublished(root: string): boolean;
    discardIntegration(intentId: string): void;
    /** Only the host's exact note/outbox witness authorizes integration, never reportingTicket=root. */
    recoverIntegrations(accepted: (i: DeliveryIntegration) => boolean | null, delivered?: (i: DeliveryIntegration) => boolean): void;
    /** Persist intent before the engine report; rejected reports discard it. Recovery only uses retained matching reports. */
    prepare(input: ReadyDelivery): string;
    discard(intentId: string): void;
    /**
     * #1542: a witnessed declaration replaces the copies of it its reporting ticket left pending before, so repeats hold one slot;
     * the kept copy carries their rework events. Only recovery calls it, newest first, on verdicts that prove a witness.
     */
    private settle;
    /** #1542: the root of each waiting declaration, one entry per declaration, for the full-ledger refusal. */
    pendingRoots(): string[];
    complete(intentId: string): DeliverableRow;
    /** `collapse` false: no verdict proves a witness (the team history cannot be read), so no copy may stand for another. */
    recover(accepted: (p: ReadyDelivery & {
        intentId: string;
    }) => boolean | null, collapse?: boolean): void;
    score(proof: unknown, team: string, id: string, value: unknown, reason?: unknown, feedback?: unknown, label?: string): Record<string, unknown>;
    /** #1244 / dsh-prompt-templates#140: mark an intermediate or non-gradable delivery as unrated ('skip') with a mandatory reason. */
    skip(proof: unknown, team: string, id: string, reason: unknown, feedback?: unknown, label?: string): Record<string, unknown>;
}
