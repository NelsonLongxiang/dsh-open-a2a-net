import { type Answer } from './kept-answer.ts';
/**
 * Whether a delivery's text may be redelivered: only one the ledger has no correspondence for (a steer, whose text was
 * lost). Any tracked delivery — reserved (outcome unknown), enqueued, claimed, cancelled or failed — is reconciled through
 * that correspondence, never redelivered blindly (#693 review F1).
 */
export declare function redeliverable(delivery: {
    readonly state: string;
} | undefined): boolean;
/** `text` clipped to at most `max` UTF-8 bytes on a character boundary. */
export declare function clipUtf8(text: string, max: number): {
    text: string;
    truncated: boolean;
};
/**
 * Redeliver a lost delivery's kept text to its receiver, as a queued delivery of the original task (`relay` passes the
 * task id, so the ledger's correspondence tracks it). True when an attempt was made — including one whose outcome is
 * unknown (its reservation then stands, and it is reconciled, never retried blindly); false when nothing happened.
 */
export declare function redeliverLost(d: {
    readonly deliveryFor: (taskId: string) => {
        readonly state: string;
    } | undefined;
    readonly bodies: Pick<TaskBodies, 'read'>;
    readonly relay: (text: string, from: string, taskId: string) => void;
    readonly warn: (taskId: string, error: unknown) => void;
}, receiver: string, taskId: string): boolean;
export declare const TASK_BODY_MAX: number;
export declare const TASK_BODIES_MAX = 512;
export declare const TASK_BODY_TTL_MS: number;
export interface TaskBody {
    readonly taskId: string;
    /** The session id it was delivered to: the only reader. */
    readonly receiver: string;
    /** Who sent it (the caller as admitted). */
    readonly from: string;
    readonly text: string;
    readonly truncated: boolean;
    readonly at: number;
    readonly expiresAt: number;
    /** The address it was sent to, when it was another than the receiver's own. */
    readonly team?: string;
    /** It came over the wire, and nothing proved that `from` sent it. */
    readonly unproved?: true;
    /** When the receiver took it up, and what it answered without a receipt. */
    readonly read?: number;
    readonly answer?: Answer;
}
export declare class TaskBodies {
    private readonly path;
    private readonly now;
    private bodies;
    /** @param path - the store file ('' = memory only, for tests). */
    constructor(path: string, now?: () => number);
    /**
     * Keep a delivery's text for its receiver; to another one the task is theirs from then on.
     * @param known - whether the ledger still has a delivery under this number: then nothing new arrives under it, whoever it is for, and nothing changes. Else the number is used anew, and these words take the place of the old ones, but not of a proved sender's when nothing proves this one, nor the other way round.
     */
    keep(taskId: string, receiver: string, from: string, text: string, { team, unproved, known }?: {
        readonly team?: string | undefined;
        readonly unproved?: boolean;
        readonly known?: boolean;
    }): void;
    /** It was not delivered after all. */
    drop(taskId: string, receiver: string): void;
    /** The body of `taskId` if `receiver` is the session it was delivered to (anyone else: undefined, as for a missing one). */
    read(taskId: string, receiver: string): TaskBody | undefined;
    /** All that is kept, the oldest first. */
    all(): readonly TaskBody[];
    /** `receiver` took it up. Only the first time counts. */
    taken(taskId: string, receiver: string): void;
    /** What `receiver` answered without a receipt. The last one counts. */
    answered(taskId: string, receiver: string, text: string): void;
    /** A mark is only for who reads along: that it could not be written stops nothing. */
    private mark;
    /** Whom it was given to last has it. */
    private held;
    private live;
    private persist;
}
