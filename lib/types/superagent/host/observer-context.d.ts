/**
 * #931 R1b/R1e: the observer's read of one teammate (design docs/design/931-team-assistant-remaining-design.md §2.1), behind
 * `a2a_ticket_read { kind: 'context' }`: `summary` (the default, one screen from the host's own facts), and `turns` / `errors`,
 * pure views over the turns #931 R1a projects from the host log.
 *
 * Fail-closed throughout:
 *  - only a session of the observer's own team whose role is router or member can be read; anything else is `not-team`,
 *    whether or not the session exists, so the answer never tells an observer what lives on another team;
 *  - a turn's input is shown only when every line of it has a raw source kind the caller names as visible; any other kind
 *    (the owner, a relayed message, an unknown or missing kind) reads `[owner-input-redacted]`, because R1a does not tell
 *    the owner from a member. Environment lines the harness adds on its own are left out of that judgment and never shown;
 *  - a line naming a credential place reads `[credential-content-redacted]`, and secret-looking values are blanked in the rest;
 *  - the audit row (metadata and the byte count only, never text) is written before anything is returned, and a failed
 *    write refuses the read (`audit-unavailable`);
 *  - a restricted seat (one the host never paraphrases) is not read out in any view: the answer is `restricted`, with the
 *    seat, how many turns its log holds and when it was last active, and nothing it or anyone wrote.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/observer-context
 */
import type { RecentTranscriptProjection, TranscriptTurn } from '../../session-transcript.ts';
export declare const OBSERVER_CONTEXT_TURNS_DEFAULT = 5;
export declare const OBSERVER_CONTEXT_TURNS_MAX = 20;
/** One text field in the turns view. */
export declare const OBSERVER_CONTEXT_TEXT_CAP = 2000;
/** The whole answer, as UTF-8 JSON. */
export declare const OBSERVER_CONTEXT_RESPONSE_CAP: number;
export declare const OWNER_INPUT_REDACTED = "[owner-input-redacted]";
export declare const CREDENTIAL_CONTENT_REDACTED = "[credential-content-redacted]";
/**
 * The input kinds the observer is shown (#1259). Both are set by the host only, and neither holds the owner's words or
 * text from outside this team: the team assistant's own line (`a2a_user session prompt`) and the host's note of a decision
 * on a proposal. `a2a-relay` is not here: one kind carries host dispatches, teammates and other hosts alike.
 */
export declare const OBSERVER_VISIBLE_INPUT_KINDS: ReadonlySet<string>;
/**
 * Lines the harness adds about the environment. They are never shown and they do not decide whether a turn's input is:
 * most turns carry some, so judging by them would hide everything. Only kinds that cannot carry a person's or another
 * session's words belong here; a kind not listed counts as input.
 */
export declare const OBSERVER_ENVIRONMENT_KINDS: ReadonlySet<string>;
export type ObserverContextView = 'summary' | 'turns' | 'errors';
/** One short text of the summary view (a report, a self-check conclusion); a title is cut shorter. */
export declare const OBSERVER_SUMMARY_TEXT_CAP = 500;
export declare const OBSERVER_SUMMARY_TITLE_CAP = 200;
export declare const OBSERVER_SUMMARY_TICKETS = 10;
export declare const OBSERVER_SUMMARY_CHECKS = 3;
export declare const OBSERVER_SUMMARY_TEMPLATES = 10;
export declare const OBSERVER_SUMMARY_INTERVENTIONS = 5;
/** What the host knows of one seat now. An absent source stays absent: it is never shown as zero or as nothing there. */
export interface SeatFacts {
    /** In a turn now; undefined when the session is not loaded here. */
    readonly busy?: boolean;
    /** #931 R3c: the team's configured goal statement, if set. */
    readonly goal?: string;
    readonly openTickets: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly stage: unknown;
    }>;
    readonly lastReport?: {
        readonly ticketId: string;
        readonly state: string;
        readonly summary: string;
        readonly at: string;
    };
    readonly queues?: {
        readonly queued: number;
        readonly steered: number;
    };
    readonly lastStopReason?: string;
    /** Oldest first, as the prompt-template plugin keeps them. */
    readonly selfChecks?: ReadonlyArray<{
        readonly kind: string;
        readonly conclusion: string | null;
        readonly deadline: string | null;
        readonly at: string;
    }>;
    readonly lessons?: {
        readonly right: number;
        readonly wrong: number;
    };
    readonly templates?: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
    }>;
    /** Oldest first. */
    readonly interventions?: ReadonlyArray<{
        readonly at: string;
        readonly source: string;
        readonly template: string;
    }>;
}
export interface ContextSummary {
    readonly role: string;
    readonly state: 'working' | 'idle' | 'unloaded';
    readonly idleMs: number | null;
    /** The team's goal; null until the team keeps one (#931 R3). */
    readonly goal: string | null;
    openTickets: Array<{
        id: string;
        title: string;
        stage: unknown;
    }>;
    readonly openTicketCount: number;
    readonly lastReport: {
        ticketId: string;
        state: string;
        summary: string;
        at: string;
    } | null;
    readonly queues: {
        queued: number;
        steered: number;
    } | null;
    readonly lastStopReason: string | null;
    recentSelfChecks: Array<{
        kind: string;
        conclusion: string | null;
        deadline: string | null;
        at: string;
    }> | null;
    readonly lessonBalance: {
        right: number;
        wrong: number;
        source: 'dsh-prompt-templates';
    } | null;
    readonly balanceUnavailableReason?: string;
    activeTemplates: Array<{
        id: string;
        name: string;
    }> | null;
    recentInterventions: Array<{
        at: string;
        source: string;
        template: string;
    }> | null;
}
/** The summary view of one seat: host facts only, no session text; every free text redacted and cut. */
export declare function contextSummary(role: string, facts: SeatFacts, lastActivity: number | undefined, now: number): ContextSummary;
export interface ContextTurn {
    readonly turnIndex: number | null;
    readonly at: number | null;
    readonly inputKind: string | null;
    readonly inputText: string | null;
    readonly assistantText: string | null;
    readonly toolCalls: ReadonlyArray<{
        readonly name: string;
        readonly ok: boolean;
        readonly errorCode?: string;
    }>;
}
export interface ContextError {
    readonly turnIndex: number | null;
    readonly at: number | null;
    readonly tool: string;
    readonly code: string;
}
/** `turns`: absent is the default; anything but an integer 1..20 is refused, never clamped into a different read. */
export declare function parseContextTurns(value: unknown): number | undefined;
/** One text field as the observer may see it: credential places blanked whole, secret-looking values blanked, then cut. */
export declare function redactContextText(text: string, cap?: number): string;
/** The newest `count` turns, oldest first, as the observer may read them. */
export declare function contextTurns(turns: readonly TranscriptTurn[], count: number, agentKinds: ReadonlySet<string>): ContextTurn[];
/** The failed tool calls in the newest `count` turns. R1a keeps the code only, so there is no message to leak. */
export declare function contextErrors(turns: readonly TranscriptTurn[], count: number): ContextError[];
export interface ObserverContextAudit {
    readonly kind: 'observer.context.read';
    readonly team: string;
    readonly actor: string;
    readonly target: string;
    readonly view: ObserverContextView;
    readonly turns: number;
    readonly bytes: number;
}
export interface ObserverContextDeps {
    /** The team the reading observer serves, or undefined when the caller is not an observer. */
    readonly observerTeam: (actor: string) => string | undefined;
    /** The team and role of a session, or undefined when it is on no team here. */
    readonly seat: (session: string) => {
        readonly team: string;
        readonly role: string;
    } | undefined;
    readonly turnsOf: (session: string) => readonly TranscriptTurn[] | undefined;
    /** #990: optional bounded tail reader; when supplied, avoids projecting full session text for summary/errors/tail views. */
    readonly recentTurnsOf?: (session: string, options: {
        readonly maxTurns: number;
        readonly includeText: boolean;
    }) => RecentTranscriptProjection | undefined;
    readonly factsOf: (session: string) => SeatFacts;
    /** Whether the session is restricted: what it holds is never paraphrased. A check that throws reads as restricted. */
    readonly restricted?: (session: string) => boolean;
    readonly now: () => number;
    /** Raw source kinds whose text is shown ({@link OBSERVER_VISIBLE_INPUT_KINDS} on a real host); everything else is hidden as the owner's. */
    readonly agentKinds: ReadonlySet<string>;
    /** Writes the audit row; false or a throw refuses the read. */
    readonly audit: (row: ObserverContextAudit) => boolean;
}
export type ObserverContextResult = ({
    readonly ok: true;
    readonly session: string;
    readonly view: 'summary';
    truncated: boolean;
} & ContextSummary) | {
    readonly ok: true;
    readonly session: string;
    readonly view: 'turns';
    readonly turns: ContextTurn[];
    readonly truncated: boolean;
} | {
    readonly ok: true;
    readonly session: string;
    readonly view: 'errors';
    readonly errors: ContextError[];
    readonly truncated: boolean;
} | {
    readonly ok: false;
    readonly code: 'restricted';
    readonly error: string;
    readonly session: string;
    readonly role: string;
    readonly turnCount: number | null;
    readonly lastActivityAt: string | null;
} | {
    readonly ok: false;
    readonly code: 'not-observer' | 'not-team' | 'turns' | 'view' | 'no-log' | 'audit-unavailable';
    readonly error: string;
};
export declare function readObserverContext(deps: ObserverContextDeps, actor: string, args: {
    session_id?: unknown;
    view?: unknown;
    turns?: unknown;
}): ObserverContextResult;
