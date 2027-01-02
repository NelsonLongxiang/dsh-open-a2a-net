/**
 * #931 R3a-2b: the beat of the assistant events. Once a minute the host asks this for a look at the team, hands it to the
 * decision core (assistant-events.ts), tells the observer what is new in one message, and keeps what was told in a file so a
 * restart tells nothing twice. It reads nothing itself: the host supplies the team's snapshot, the place to keep the state and
 * the way to reach the observer, so each can be driven by a test.
 *
 * Quiet by default: nothing runs unless the owner has turned `assistantEvents` on, and turning it off forgets what was kept, so
 * turning it on again begins as a fresh listener. A beat that cannot see the team (a source failed, the team is paused, the host
 * has just started) or has no observer to tell changes nothing. What was not delivered is not kept as told: the next beat says it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-events-runner
 */
import { type AssistantEvent, type AssistantEventsRule, type EngineState, type TeamSnapshot } from './assistant-events.ts';
import type { ScorecardFlowInput } from './assistant-scorecard.ts';
/** How often the host takes a beat. */
export declare const ASSISTANT_EVENTS_BEAT_MS = 60000;
/** How long an event may wait for the observer to settle it, and how long the limit looks back: an hour (the same quiet period as the health check). */
export declare const ASSISTANT_EVENTS_HOUR_MS = 3600000;
/** Default timeout for an optional async ygl evidence probe so a slow ygl call never blocks a beat. */
export declare const YGL_PROBE_TIMEOUT_MS = 3000;
/** #931 R3c (design §2.3 D): result of an optional ygl evidence probe for `TeamSettings.goal.node`. */
export type YglEvidenceProbeResult = {
    readonly ok: true;
    readonly latestEvidenceAt: number | null;
} | {
    readonly ok: false;
    readonly reason: string;
};
/** #931 R3c: optional injectable probe checking latest ygl evidence timestamp (ms) for `goal.node`. */
export type YglEvidenceProbe = (nodeId: string) => YglEvidenceProbeResult | Promise<YglEvidenceProbeResult>;
/** The token an event carries, so the host can see the observer acted on it. */
export declare const eventToken: (id: string) => string;
/** Lightweight bounded flow counters kept by the runner for the R3e scorecard (`teamFlow` layer). */
export interface RunnerFlowCounters {
    readonly freeMinutes: number;
    readonly haltMinutes: number;
    readonly pileCount: number;
    readonly jamCount: number;
    readonly responseDelaysMs: readonly number[];
}
/** An event the observer was told and has not settled. */
export interface OpenEvent {
    readonly id: string;
    readonly key: string; /** The line it was told with, for the owner's card. */
    readonly line: string;
    readonly toldAt: number; /** The sessions it was told to. */
    readonly to: readonly string[];
}
export interface RunnerDeps {
    /** The owner's rule; undefined or `enabled: false` is off. */
    readonly rule: () => AssistantEventsRule | undefined;
    /** The sessions to tell: the team's observers. */
    readonly observers: () => readonly string[];
    /** The team now, or undefined when it cannot be seen at this beat. */
    readonly snapshot: () => TeamSnapshot | undefined;
    /** Whether the session took the message. */
    readonly deliver: (session: string, text: string) => boolean;
    /** What was kept: what the file holds (undefined when there is none), a way to write it, and to forget it. */
    readonly kept: {
        readonly read: () => unknown;
        readonly write: (data: object) => void;
        readonly clear: () => void;
    };
    /** Puts an event the observer did not settle in an hour (or that nobody could be told for an hour) in front of the owner; false when no card could be raised, and it is tried again. */
    readonly escalate: (item: {
        readonly token: string;
        readonly text: string;
        readonly why: 'unsettled' | 'undelivered';
    }) => boolean;
    readonly now: () => string;
    readonly logger: {
        readonly info: (format: string, ...args: unknown[]) => void;
        readonly warn: (format: string, ...args: unknown[]) => void;
    };
    /** #931 R3c: optional ygl evidence probe for `FOCUS` when `TeamSettings.goal.node` is set. Absent or failing degrades to `ygl-skipped`. */
    readonly yglEvidenceProbe?: YglEvidenceProbe;
    /** Optional timeout (ms) for async `yglEvidenceProbe`; defaults to `YGL_PROBE_TIMEOUT_MS`. */
    readonly yglProbeTimeoutMs?: number;
}
/** Apply the outcome of an optional ygl evidence probe to `snap.goal`, always setting explicit `yglStatus` (never silently treating a missing/failed probe as no progress). */
export declare function applyYglProbeResult(snap: TeamSnapshot, result: YglEvidenceProbeResult | undefined): TeamSnapshot;
/** One event as a line of the message, without its token. */
export declare function eventLine(event: AssistantEvent): string;
/** The one message of a beat: each event with the token the observer quotes to settle it. */
export declare function renderEvents(events: readonly AssistantEvent[], at: string, ids: readonly string[]): string;
export declare class AssistantEventRunner {
    private readonly d;
    private state;
    private kept;
    /** What the file holds now, to write only when it changes. */
    private written;
    /** Single-flight guard when an async ygl evidence probe is running so overlapping timer ticks never pile up. */
    private probing;
    constructor(d: RunnerDeps);
    /** One beat. Never throws. Synchronous when no async ygl probe is needed; single-flight when an async probe is in flight. */
    tick(): void;
    /** One beat awaiting an optional async ygl evidence probe (with timeout and fail-safe `ygl-skipped` degradation). Never throws. */
    tickAsync(): Promise<void>;
    /**
     * The observer did something with this text (a request, a note, a card, a decision, an a2a_user call): every open event it was
     * told whose token the text carries is settled. Never throws.
     * @returns how many were settled.
     */
    settle(session: string, text: string): number;
    /** What is open now (for the host's views and tests). */
    openEvents(): readonly OpenEvent[];
    /** #931 R3e: accumulated team-flow counters derived from event beats and settlements. */
    flowMetrics(): ScorecardFlowInput;
    private load;
    private persist;
    private prepareBeat;
    private awaitProbe;
    private beatSync;
    private beatAsync;
    private finishBeat;
    /** The state in memory (for the host's health view and tests). */
    current(): EngineState;
}
