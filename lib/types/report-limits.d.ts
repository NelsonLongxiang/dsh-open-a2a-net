/** Shared report limits for both the host and the reporting client before compression. */
import type { MachineReport, ReportedSession } from './machine-reports.ts';
export declare const REPORT_BODY_MAX_BYTES: number;
export declare const SESSIONS_MAX = 200;
/** Keep existing windows, held sessions and metadata intact; take one row per indexed source in turn. */
export declare function additionalSessions(base: MachineReport, sources: readonly (readonly ReportedSession[])[]): ReportedSession[];
