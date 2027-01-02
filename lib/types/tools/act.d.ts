import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Config } from '../index.ts';
import type { JoinedSessions } from '../joined-store.ts';
import type { DescriptionAlias } from '../superagent/host/tool-manifest.ts';
type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
/** Everything the action-plane tools capture from apply(). */
export interface ActToolsDeps {
    readonly ctx: Context;
    readonly config: Config;
    readonly logger: ReturnType<Context['logger']>;
    readonly joinedSessions: JoinedSessions;
    readonly reportRing: {
        at: number;
        level: 'info' | 'warning' | 'error';
        message: string;
        session: string;
        task?: string;
    }[];
    readonly recordTeamAudit: (action: 'join' | 'leave' | 'archive-prune' | 'agent-less', team: string, id: string, ok: boolean, reason?: string) => void;
    readonly id8: (id: string) => string;
    readonly routeTrunk: (args: {
        team: string;
        message: string;
        context_id?: string;
        async?: boolean;
        handoff_task_id?: string;
    }, agent: Agent | undefined, signal: AbortSignal, hostCaller?: string) => Promise<Record<string, JsonValue>>;
    readonly alias?: DescriptionAlias;
    readonly now?: () => number;
}
/** #990: a2a_report rate-limit window (30s), loop-breaker window (10m), dedup cap (512), and separate loop-cooldown cap (2048, 按最近写入淘汰 / write-order eviction). */
export declare const REPORT_RATE_WINDOW_MS = 30000;
export declare const REPORT_LOOP_WINDOW_MS = 600000;
export declare const REPORT_DEDUP_MAX = 512;
export declare const REPORT_LOOP_COOLDOWN_MAX = 2048;
/**
 * Build the five registrars. Invoke each at the tool's original registration
 * position — the registry order the model sees must not change.
 */
export declare function createActTools(deps: ActToolsDeps): {
    registerReport: () => void;
    registerRoute: () => void;
    reportDedupStats: () => {
        readonly loopEntries: number;
        readonly lastAtEntries: number;
        readonly cooldownEntries: number;
    };
    hasReportDedupEntry: (session: string, message: string) => {
        readonly inLoopRing: boolean;
        readonly inLastAt: boolean;
        readonly inCooldown: boolean;
    };
};
export {};
