/**
 * Reception desk (`/__dsh_a2a/desk/ask`, `/__dsh_a2a/desk/talk`): answers a colleague's question using ONLY the
 * current page attached to that message and the desk's top-level manual folder — zero tools, zero runtime context,
 * isolated `desk-` sessions hidden from the A2A network and owner session lists.
 * @module @nelsonlongxiang/dsh-open-a2a-net/desk
 */
import type { AgentRegistry } from '@deepseek-ai/dsh-agent';
import type { DeskConfig } from './config.ts';
import { type OnBehalfOf } from './superagent/host/owner-delegate-scope.ts';
import type { NotWoken } from './wake-guard.ts';
export declare const DESK_SESSION_PREFIX = "desk-";
export declare const DESK_TEXT_MIN = 1;
export declare const DESK_TEXT_MAX = 2000;
export declare const DESK_PAGE_MAX = 32768;
export declare const DESK_MANUAL_MAX = 65536;
export declare const DESK_TALK_LIMIT = 50;
export declare const DESK_RATE_LIMIT_PER_MIN = 6;
export declare const DESK_RATE_WINDOW_MS = 60000;
export declare const DESK_MAX_CONCURRENT = 4;
export declare const DESK_IDLE_DISPOSE_MS: number;
export declare const DESK_TURN_TIMEOUT_MS = 120000;
export declare const DESK_CANCEL_GRACE_MS = 1500;
export declare const DESK_DISPOSE_TIMEOUT_MS = 10000;
export declare const DESK_ISOLATE_TIMEOUT_MS = 10000;
export declare const DESK_HEARTBEAT_MS = 15000;
/** Whether a session id matches the full deterministic shape produced by `deskSessionId()` (`desk-<name>-<YYYYMMDD>-<16hex>`). */
export declare const isDeskSessionId: (id: string) => boolean;
/** Local calendar day as `YYYYMMDD`. */
export declare function deskDayStamp(now: Date): string;
/** Deterministic per-colleague per-day session id: `desk-<name>-<YYYYMMDD>-<sha256(name + \0 + id).slice(0,16)>`. */
export declare function deskSessionId(deskName: string, colleagueId: string, now?: Date): string;
/** Validate configured desks; invalid entries or duplicate names are dropped with a warning. */
export declare function normalizeDesks(raw: readonly DeskConfig[] | undefined, warn?: (msg: string) => void): Map<string, DeskConfig>;
export type ManualReadResult = {
    readonly ok: true;
    readonly text: string;
    readonly chars: number;
    readonly files: readonly string[];
} | {
    readonly ok: false;
    readonly code: 'manual-too-long';
    readonly excess: number;
    readonly total: number;
    readonly max: number;
} | {
    readonly ok: false;
    readonly code: 'manual-unreadable';
    readonly detail: string;
};
/** Read top-level regular `*.md` and `*.txt` files (sorted by name, no symlinks) up to 65,536 chars. */
export declare function readDeskManual(folder: string): ManualReadResult;
/** Verbatim reception-desk system prompt. */
export declare function buildDeskSystemPrompt(title: string, manual: string): string;
export interface DeskPageInput {
    readonly title: string;
    readonly url: string;
    readonly text: string;
}
/** Normalize optional page payload; truncates text over 32,768 chars with the required note. */
export declare function normalizeDeskPage(raw: unknown): {
    readonly ok: true;
    readonly page?: DeskPageInput;
    readonly chars: number;
    readonly truncated: boolean;
} | {
    readonly ok: false;
    readonly error: string;
};
/** Build the two-block user message: Block 1 = colleague question; Block 2 (optional) = attached page data. */
export declare function buildDeskUserBlocks(colleague: OnBehalfOf, text: string, page?: DeskPageInput): Array<{
    readonly type: 'text';
    readonly text: string;
}>;
export interface DeskTalkLine {
    readonly who: 'colleague' | 'desk';
    readonly text: string;
    readonly at: number;
}
export interface DeskEventLike {
    readonly type: string;
    readonly time?: number;
    readonly data?: Readonly<Record<string, unknown>>;
}
/**
 * Extract the last `limit` colleague/desk turns from session events, NEVER returning attached page blocks or
 * messages written outside the reception desk (e.g. directly in DSH's own UI).
 */
export declare function extractDeskTalk(events: Iterable<DeskEventLike>, limit?: number): DeskTalkLine[];
export interface DeskAuditEvent {
    readonly desk: string;
    readonly colleague: string;
    readonly chars: number;
    readonly textSha256: string;
    readonly pageChars: number;
    readonly outcome: string;
}
export type DeskPreRefusal = {
    readonly ok: false;
    readonly status: 400 | 404 | 409 | 429 | 503;
    readonly code: string;
    readonly error: string;
    readonly excess?: number;
    readonly max?: number;
};
export interface DeskStreamSink {
    onText(chunk: string): void;
    onDone(fullText: string): void;
    onError(code: string, message: string): void;
}
export interface DeskAskRequest {
    readonly desk: string;
    readonly colleague: unknown;
    readonly text: unknown;
    readonly page?: unknown;
    readonly request_id?: unknown;
}
export interface DeskDefaultModel {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
}
export interface DeskServiceDeps {
    readonly desks: () => ReadonlyMap<string, DeskConfig>;
    readonly agents: () => Pick<AgentRegistry, 'get' | 'create' | 'resume'> | undefined;
    /** Host default model selection (`ctx.agentDefaultModel.currentSelection()`), merged under desk overrides. */
    readonly defaultModel?: () => DeskDefaultModel | undefined;
    /** Pin an explicit session title before the first turn so DSH's auto-title plugin never sends an extra LLM call. */
    readonly renameSession?: (session: unknown, title: string) => void;
    /** Optional compaction plugin (`@deepseek-ai/dsh-compaction-basic`) mounted inside each desk agent's isolated scope so long-day conversations compact automatically. */
    readonly compactionPlugin?: () => Promise<unknown>;
    /** Whether a persisted session log already exists on disk for `sessionId`. */
    readonly hasPersisted: (sessionId: string) => Promise<boolean>;
    /** Release a `desk-` session currently held open by another consumer (e.g. DSH UI) before reopening cleanly. */
    readonly releaseOther: (sessionId: string) => Promise<void>;
    /** Host memory guard check; returns refusal when host memory is too tight to open a session. */
    readonly checkMemory: () => NotWoken | undefined;
    /** Read events from a cold on-disk session log without waking the session. */
    readonly readColdEvents: (sessionId: string) => readonly DeskEventLike[];
    readonly warn: (message: string) => void;
    readonly now?: () => Date;
    readonly idleDisposeMs?: number;
    readonly turnTimeoutMs?: number;
    readonly cancelGraceMs?: number;
    readonly disposeTimeoutMs?: number;
    readonly isolateTimeoutMs?: number;
    readonly rateWindowMs?: number;
}
export type DeskAskPrepared = DeskPreRefusal | {
    readonly ok: true;
    readonly auditBase: Omit<DeskAuditEvent, 'outcome'>;
    readonly release: () => void;
    readonly run: (sink: DeskStreamSink, onOutcome: (outcome: string) => void) => Promise<void>;
};
export type DeskTalkResult = DeskPreRefusal | {
    readonly ok: true;
    readonly desk: string;
    readonly colleague: string;
    readonly working: boolean;
    readonly messages: readonly DeskTalkLine[];
};
/** Coordinates desk sessions, isolation setup, concurrency/rate limits, streaming, idle disposal, and cold talk reads. */
export declare class DeskService {
    private readonly d;
    private readonly owned;
    private readonly inFlight;
    private readonly activeByDesk;
    private readonly rateHits;
    private readonly seenRequests;
    private disposed;
    constructor(d: DeskServiceDeps);
    private now;
    private idleMs;
    private timeoutMs;
    private cancelGraceMs;
    private disposeTimeoutMs;
    private isolateTimeoutMs;
    private rateMs;
    private clearIdle;
    private armIdle;
    private trackRequestId;
    private pruneRate;
    /** Validate inputs, check limits/manual/memory, open or resume the isolated desk agent, and return the streaming runner. */
    prepareAsk(req: DeskAskRequest): Promise<DeskAskPrepared>;
    /** Read today's recent messages for `(desk, colleague)` without waking an asleep session. */
    talk(deskName: string, rawColleagueId: unknown): DeskTalkResult;
    private ensureIsolated;
    private disposeOwned;
    private releaseSlot;
    /** Dispose all timers and owned desk agents on plugin shutdown. */
    dispose(): void;
}
