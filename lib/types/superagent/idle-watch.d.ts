export interface SelfCheckRow {
    kind: string;
    conclusion: string | null;
    deadline: string | null;
    at: string;
}
export type IdleCode = 'session-no-selfcheck' | 'session-orphan-stop' | 'session-wait-overdue';
export interface IdleFinding {
    code: IdleCode;
    minutes?: number;
    detail?: string;
}
/** The host's existing criteria: rows belong to this assignment; diagnostic rows never hide a conclusion. */
export declare function selfCheckIdle(rows: readonly SelfCheckRow[], since: number, now: number, quietMinutes: number): IdleFinding | undefined;
export interface WatchEvent {
    type: 'IDLE' | 'FREE' | 'BACK';
    member: string;
    name?: string;
    ticket?: string;
    title?: string;
    minutes?: number;
    reason?: IdleCode;
    report?: {
        state: string;
        summary: string;
    };
}
export type WatchNoteReason = 'idle-sweep-off' | 'idle-sweep-on' | 'idle-sweep-unreadable';
export interface WatchNoteEvent {
    type: 'NOTE';
    reason: WatchNoteReason;
    detail: string;
}
export type WatchOutputEvent = WatchEvent | WatchNoteEvent;
interface WatchAlert {
    assignmentId: string;
    event: WatchEvent;
}
export interface WatchMember {
    kind: 'idle' | 'free' | 'busy';
    name?: string;
    alerts: readonly WatchAlert[];
}
export type WatchState = ReadonlyMap<string, WatchMember>;
/** Consume the actual host idleSweep output; never reconstruct its thresholds or read private self-checks in the CLI. */
export declare function watchState(snapshot: unknown, focus?: RegExp): WatchState;
/** Minutes passing alone is not a new incident. Removed members disappear; missing data never implies BACK/FREE. */
export declare function watchChanges(previous: WatchState, current: WatchState): WatchEvent[];
/**
 * #924 S2-a: surface settings.idleSweep off/on transitions once without changing its default (off), and say apart when
 * it is on but the host cannot read self-check records (`executor.idleSweepReader`; a host that does not send it says nothing).
 */
export declare function watchIdleSweepNote(snapshot: unknown, previousEnabled: boolean | undefined, previousUnreadable?: boolean): {
    enabled: boolean;
    unreadable?: true;
    event?: WatchNoteEvent;
};
export declare function watchLine(event: WatchOutputEvent): string;
export {};
