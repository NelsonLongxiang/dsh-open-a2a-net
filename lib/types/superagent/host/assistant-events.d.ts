/**
 * #931 R3a (design docs/design/931-team-assistant-remaining-design.md §2.3 A): when a team assistant is told something. This file
 * is the decision core only: given what the team looks like now and what was told before, which events are new. It reads no
 * host state, sets no timer and sends nothing; the host feeds it a snapshot once a beat and delivers what it returns.
 *
 * Edge-triggered: an event is told when a condition begins to hold (after its own hold time), and its recovery is told once when
 * it stops. A condition that keeps holding says nothing more. What was told is part of the state the host keeps, so a restart does
 * not tell it again. A state that is missing or unreadable is a fresh start: what is already true is adopted without telling it on
 * that first beat, and told once, as carried over, when it still holds a cooldown later, so a team that was already stuck when the
 * host came up is not left unannounced.
 *
 * A recovery needs evidence: the seat is loaded and known to be moving or to hold nothing, the team is seen moving. A seat that
 * is unloaded, has left the team or whose state is not known is not a recovery; what was told about it is kept as it was.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-events
 */
/** What can be told, in the order a message lists them. */
export declare const ASSISTANT_EVENT_CODES: readonly ["IDLE", "FREE", "HALT", "QUIET", "PILE", "JAM", "CARD", "FOCUS", "BALANCE", "SELF"];
export type AssistantEventCode = typeof ASSISTANT_EVENT_CODES[number];
/** BACK: a seat that was stuck is moving again; MOVE: the team that was still is moving again. */
export type RecoveryCode = 'BACK' | 'MOVE';
export interface EventConfig {
    readonly on: readonly AssistantEventCode[];
    /** A seat that holds open tickets stands idle, its last report not `ready`, this long. */
    readonly idleMin: number;
    /** A member holds no ticket and stands idle this long. */
    readonly freeMin: number;
    /** Every seat of the team stands idle and nothing waits for any of them, this long. */
    readonly haltMin: number;
    /** Nothing on any ticket of the team changed this long. */
    readonly quietMin: number;
    /** A seat has this many messages waiting for it. */
    readonly pile: number;
    /** A card waits for the assistant this long. */
    readonly cardWaitMin: number;
    /** What was already true when the listener began is told once, as carried over, if it still holds this long after. */
    readonly cooldownMin: number;
    /** How many events the host tells the observer in an hour, at most: the rest wait for room and are told then. */
    readonly maxPerHour: number;
}
export declare const DEFAULT_EVENT_CONFIG: EventConfig;
/**
 * @param raw - the owner's thresholds (an object, possibly with only some of them), or undefined for the defaults.
 * @returns the thresholds with defaults filled in, or the reason one is refused.
 */
export declare function parseEventConfig(raw: unknown): EventConfig | string;
/** The team setting: whether the assistant is told these events at all (off unless the owner turns it on), and the thresholds. */
export interface AssistantEventsRule extends EventConfig {
    readonly enabled: boolean;
}
/**
 * @param raw - the settings value: an object with `enabled` and any of the thresholds, or null to clear it.
 * @returns the rule with defaults filled in, undefined for cleared, or the reason it is refused.
 */
export declare function parseAssistantEvents(raw: unknown): AssistantEventsRule | undefined | string;
/** The rule as stored: one that cannot be read back is off, never half on. */
export declare function restoreAssistantEvents(raw: unknown): AssistantEventsRule | undefined;
/** #931 R3c: default cadence in minutes before `FOCUS` alerts on missing goal progress. */
export declare const TEAM_GOAL_DEFAULT_EVERY_MIN = 30;
/** Maximum goal text length in Unicode code points. */
export declare const TEAM_GOAL_TEXT_MAX = 500;
/** #931 R3c: the team's static goal statement and cadence for `FOCUS`. Absent by default. */
export interface TeamGoalRule {
    readonly text: string;
    /** Optional ygl-trees node id whose latest evidence timestamp is checked on each beat. */
    readonly node?: string;
    /** Minutes without progress before `FOCUS` fires (integer 1..1440, default 30). */
    readonly everyMin: number;
    /** Host-stamped ISO time when this goal took effect; never taken from a request. */
    readonly updatedAt?: string;
}
/**
 * Parse a `TeamSettings.goal` update. `null` clears it; any `updatedAt` in the request is ignored (stamped by the host).
 */
export declare function parseTeamGoal(raw: unknown): TeamGoalRule | undefined | string;
/** Stamp `updatedAt` on the host when a goal is first set or changed; keep the existing stamp when unchanged. */
export declare function stampTeamGoal(previous: TeamGoalRule | undefined, next: TeamGoalRule | undefined, now: string): TeamGoalRule | undefined;
/** Restore a stored `TeamGoalRule` from disk; a corrupt value restores as absent. */
export declare function restoreTeamGoal(raw: unknown): TeamGoalRule | undefined;
/** One seat of the team as the host sees it at this beat. Observers and assistants are never listed. */
export interface SeatSnapshot {
    readonly session: string;
    readonly role: 'router' | 'member';
    readonly loaded: boolean;
    /** True or false when the host knows whether the seat stands idle; undefined when it does not (a source that failed is not idle). */
    readonly idle: boolean | undefined;
    /** How many open tickets it holds. */
    readonly openTickets: number;
    /** The state its latest report named, if it has made one. */
    readonly lastReport?: string;
    /** Messages waiting for it that it has not taken. */
    readonly queued: number;
}
/** A waiting card the assistant may handle. */
export interface CardSnapshot {
    readonly id: string;
    /** When it was raised, in ms. */
    readonly atMs: number;
    readonly stale: boolean;
}
/** #931 R3d: the two independent G8 balance dimensions that can trigger `BALANCE`. */
export declare const BALANCE_DIMENSIONS: readonly ["lessons", "negation"];
export type BalanceDimension = typeof BALANCE_DIMENSIONS[number];
/** #931 R3d: one local seat's G8 balance inputs (router, member, or observer itself; never remote or personal-assistant). */
export interface BalanceSeatSnapshot {
    readonly session: string;
    readonly lessonsStatus: 'ok' | 'unavailable';
    readonly lessonsImbalanced: boolean;
    readonly right?: number;
    readonly wrong?: number;
    readonly negationSufficient: boolean;
    readonly negationExceeded: boolean;
    readonly negationPer100: number;
    readonly sampleChars: number;
}
/** Explicit status of the optional ygl evidence probe for `FOCUS` (design §2.3 D). */
export type YglProbeStatus = 'fresh' | 'stale' | 'empty' | 'ygl-skipped';
/** #931 R3c: team goal progress inputs for the `FOCUS` condition on this beat. */
export interface GoalSnapshot {
    readonly text: string;
    readonly node?: string;
    readonly everyMin: number;
    /** When the goal took effect (ms); prevents firing immediately on a newly set goal. */
    readonly updatedAtMs?: number;
    /** Latest `ready` report timestamp (ms) on this team, or null when none exists yet. */
    readonly lastReadyAtMs: number | null;
    /** Latest ygl evidence timestamp (ms) when probed successfully; null if none or skipped. */
    readonly yglEvidenceAtMs?: number | null;
    readonly yglStatus: YglProbeStatus;
    /** Short reason when `yglStatus === 'ygl-skipped'`. */
    readonly yglSkipReason?: string;
}
/** #931 R3e: assistant self-scorecard breach summary for the `SELF` event (empty `breaches` when healthy). */
export interface SelfSnapshot {
    readonly breaches: readonly string[];
    readonly summary: string;
}
export interface TeamSnapshot {
    readonly nowMs: number;
    readonly seats: readonly SeatSnapshot[];
    /** The latest time anything changed on a ticket of the team, in ms; undefined when the host does not know. */
    readonly lastActivityMs: number | undefined;
    readonly cards: readonly CardSnapshot[];
    /** Optional G8 balance snapshot per local seat (including observer); absent means BALANCE is not evaluated. */
    readonly balance?: readonly BalanceSeatSnapshot[];
    /** Present only when `TeamSettings.goal` is configured; absent means `FOCUS` never fires. */
    readonly goal?: GoalSnapshot;
    /** Optional self-scorecard breach summary for the `SELF` event. */
    readonly self?: SelfSnapshot;
}
/** What the host keeps between beats. */
export interface EngineState {
    readonly v: 1;
    /** False until one beat has been taken: that beat adopts what is already true without telling it. */
    readonly baselined: boolean;
    /** `since`: when it began to hold (for an adopted one, when it was adopted). `unknownSince`: when it last could not be judged. `balanceDims`: triggering dimension(s) awaiting recovery evidence for `BALANCE`. */
    readonly conditions: Readonly<Record<string, {
        readonly since: number;
        readonly told: 'told' | 'adopted' | undefined;
        readonly unknownSince?: number;
        readonly balanceDims?: readonly BalanceDimension[];
    }>>;
    /** `adoptedAt`: the card was already there when the listener began, and has not been told yet. */
    readonly cards: Readonly<Record<string, {
        readonly stale: boolean;
        readonly waitTold: boolean;
        readonly adoptedAt?: number;
    }>>;
}
export declare const FRESH_STATE: EngineState;
/**
 * @param raw - what the host read back from its file.
 * @returns the state, or a fresh one when the file is missing or not a state this code wrote.
 */
export declare function parseEngineState(raw: unknown): EngineState;
export interface AssistantEvent {
    /** The event, or the recovery of it. */
    readonly code: AssistantEventCode | RecoveryCode;
    /** For a recovery: the event that ended. */
    readonly of?: AssistantEventCode;
    /** The seat or the card it is about; absent for the whole team. */
    readonly subject?: string;
    readonly detail: Readonly<Record<string, string | number | boolean>>;
}
/** What names one event for the host to count and to hold back: the code (or recovery), what it is about and, for a card, why. */
export declare function eventKey(event: Pick<AssistantEvent, 'code' | 'of' | 'subject' | 'detail'>): string;
/**
 * One beat.
 * @param prev - what the host kept from the last beat.
 * @param snap - the team now.
 * @param cfg - the thresholds and which events are on.
 * @param allowed - whether an event may be told at this beat (the hourly limit): one that may not is left exactly as it was in the
 * state, so the next beat that has room tells it. Absent: every event.
 * @returns the events to tell together in one message (none when nothing changed), and the state to keep.
 */
export declare function stepAssistantEvents(prev: EngineState, snap: TeamSnapshot, cfg: EventConfig, allowed?: (key: string) => boolean): {
    events: AssistantEvent[];
    state: EngineState;
};
