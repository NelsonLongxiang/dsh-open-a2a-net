/**
 * Read-only owner projection of host schedules (`GET /__dsh_a2a/user/schedules`).
 * Rebuilds each row strictly from recognized metadata fields — never `prompt`, `deliveryHistory`,
 * `involvedSessionIds`, or `target.create` paths. Rows that cannot be recognized return `undefined`
 * so the route skips them and reports their count in `unread` (omitted when zero).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-schedules
 */
/** Maximum schedules returned per read; `total` reports the full recognized count. */
export declare const USER_SCHEDULES_MAX = 200;
export type ScheduleStatus = 'active' | 'paused' | 'ended';
export type ScheduleKind = 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule';
export type ScheduleTargetKind = 'session' | 'new_once' | 'new';
export interface OwnerScheduleRow {
    readonly id: string;
    readonly title: string;
    readonly status: ScheduleStatus;
    readonly running?: true;
    readonly kind: ScheduleKind;
    readonly everySeconds?: number;
    readonly time?: string;
    readonly timeZone?: string;
    readonly weekdays?: readonly number[];
    readonly expression?: string;
    readonly rrule?: string;
    readonly nextAt?: string;
    readonly lastAt?: string;
    readonly lastDue?: string;
    readonly updatedAt?: string;
    readonly target: ScheduleTargetKind;
    readonly session?: string;
    readonly sessionName?: string;
    readonly archived?: true;
}
export interface ScheduleSessionLookup {
    name(id: string): string | undefined;
    archived(id: string): boolean;
}
/** Convert one host `ScheduleCatalogEntry` to an owner-safe row, or `undefined` when unrecognized. */
export declare function scheduleRow(raw: unknown, lookup: ScheduleSessionLookup): OwnerScheduleRow | undefined;
