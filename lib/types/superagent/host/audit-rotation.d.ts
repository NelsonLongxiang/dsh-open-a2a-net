/** Roll the live file once it reaches this size (50 MiB). */
export declare const AUDIT_MAX_BYTES: number;
/** Roll the live file once its last write is older than this (30 days). */
export declare const AUDIT_MAX_AGE_MS: number;
/** Thresholds; both default to the constants above. Tests pass smaller ones. */
export interface AuditLimits {
    readonly maxBytes?: number;
    readonly maxAgeMs?: number;
}
/** What one rotation check did. */
export interface RotationOutcome {
    readonly rotated: boolean;
    /** The archive segment the live file was renamed to, when it rotated. */
    readonly archivePath?: string;
}
/**
 * `owner-delegates-audit.jsonl.20261205T194000123Z.jsonl` — same directory, never reused.
 * A second rotation inside the same millisecond takes `seq` 2, `…123Z-2.jsonl`, and so on.
 */
export declare function auditArchiveName(auditPath: string, at: Date, seq?: number): string;
/**
 * Archive segments of that audit file, newest first: by stamp, then by sequence within one
 * millisecond (compared as numbers, so `…Z-10` is newer than `…Z-2`, and `…Z-2` newer than `…Z`).
 * Files in the directory that do not match the segment name are not listed.
 */
export declare function listAuditArchives(auditPath: string): string[];
/**
 * Roll the live file aside when it crossed either threshold.
 * @param auditPath - the live audit file.
 * @param now - the wall clock the caller already uses for its rows.
 * @param limits - size and age thresholds (defaults: 50 MiB, 30 days).
 * @returns whether it rotated, and where the segment went.
 */
export declare function rotateAuditIfNeeded(auditPath: string, now: Date, limits?: AuditLimits): RotationOutcome;
