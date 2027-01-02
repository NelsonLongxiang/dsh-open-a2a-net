/**
 * #931 R2b: what a team's observer can do through the `a2a_user` tool (design docs/design/931-team-assistant-remaining-design.md
 * §2.2). One pure core: the gates, the audit that comes before anything runs, the commands, and a sweep of what comes back.
 *
 * Fail-closed throughout: a command that is not in the manifest, or is forbidden there, is refused whatever the scope says; a
 * scope that is off or has no stamp allows nothing; a command runs only after its audit row is written; and what comes back
 * is swept of anything shaped like a credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-user
 */
import type { AssistantScopeRule } from './assistant-scope.ts';
import { type AssistantApiWriteHandler } from './assistant-api.ts';
import { type AssistantPrompt } from './assistant-session.ts';
/** Why a command is, or is not, open to the assistant. */
export type UserCommandStatus = 'allowed' | 'scope-disabled' | 'not-in-scope' | 'hard-forbidden';
/** Whether a scope is on and stamped by the host: only then does it allow anything. */
export declare function scopeActive(scope: AssistantScopeRule | undefined): scope is AssistantScopeRule & {
    readonly armedAt: string;
};
/**
 * @param scope - the team's scope.
 * @param command - the canonical command name.
 * @returns where the command stands. `help` is always open; forbidden and unlisted commands are forbidden whatever the scope.
 */
export declare function userCommandStatus(scope: AssistantScopeRule | undefined, command: string): UserCommandStatus;
/** The audit row, written before a command runs. It names what was asked and a digest of the arguments, never the arguments. */
export interface AssistantUserAudit {
    /** `a2a_user:<team>:<session>`. */
    readonly caller: string;
    /** `a2a_user.<command>`. */
    readonly action: string;
    /** The one session, ticket or card it is about, when it names one; else empty. */
    readonly target: string;
    readonly argsDigest: string;
}
/** How an `a2a_user` call shows in the node's owner-delegate audit: who it is written as, and the path it carries. */
export declare const ASSISTANT_AUDIT_NAME = "team-assistant";
export declare const ASSISTANT_AUDIT_PATH = "/__dsh_a2a/a2a_user";
/** One call as the team panel shows it: when, which seat, which command, what it named, and the digest of its arguments. Never the arguments. */
export interface AssistantCallRow {
    readonly at: string;
    readonly session: string;
    readonly command: string;
    readonly target: string;
    readonly argsDigest: string;
}
/** The audit rows of one team's assistant: written as the assistant, on the tool's path, and by a caller of that team (`a2a_user:<team>:<session>`). */
export declare function assistantAuditMatch(team: string): (row: {
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly caller?: unknown;
}) => boolean;
/**
 * A call row for the panel, or undefined when the line is not one this tool wrote (a field missing or odd): fixed fields only, each
 * checked, so a hand-written line cannot put text on the panel.
 */
export declare function projectAssistantCall(row: {
    readonly at: string;
    readonly caller?: unknown;
    readonly action?: unknown;
    readonly target?: unknown;
    readonly argsDigest?: unknown;
}, team: string): AssistantCallRow | undefined;
export interface AssistantUserDeps {
    /** The team the actor is the observer of, or undefined when it is not an observer. */
    readonly observerTeam: (actor: string) => string | undefined;
    readonly scope: () => AssistantScopeRule | undefined;
    /** Writes the audit row; false or a throw refuses the call. */
    readonly audit: (row: AssistantUserAudit) => boolean;
    /** The observer's read of a teammate (`a2a_ticket_read` kind context). */
    readonly context: (actor: string, args: {
        session_id?: unknown;
        view?: unknown;
        turns?: unknown;
    }) => Record<string, unknown>;
    /** This team's one entry: its id and the counts of what it holds. Never another team's. */
    readonly teamView: () => Record<string, unknown>;
    /** The team's open tickets and threads, compact, limited to the sections named. */
    readonly stateView: (query: {
        readonly only: readonly string[];
        readonly summaryMax?: number;
    }) => Record<string, unknown>;
    /** The cards waiting for the owner on this team, as plain fields. */
    readonly decisionView: () => readonly Record<string, unknown>[];
    /** This team's seats: session, name, role, whether loaded. Never a personal assistant's. */
    readonly membersView: () => Record<string, unknown>;
    /** Where one request of this team stands (`requestStatus`). */
    readonly requestStatus: (triggerId: string) => Record<string, unknown>;
    /** Decide one card, through the same gate the observer's own decide tool goes through; false options and stale generations are refused there. */
    readonly decide: (actor: string, args: {
        readonly card_id: string;
        readonly generation: string;
        readonly option: string;
        readonly reason: string;
    }) => Record<string, unknown>;
    /** Answer a ticket's open question with one of its options, through that gate, for the card that belongs to this ticket. */
    readonly answerWithOption: (actor: string, args: {
        readonly ticket_id: string;
        readonly card_id: string;
        readonly generation: string;
        readonly option: string;
        readonly reason: string;
    }) => Record<string, unknown>;
    /** Leave a note on an open ticket of this team, in the assistant's own name. */
    readonly note: (actor: string, ticketId: string, text: string) => Record<string, unknown>;
    /** File a request, in the assistant's own name. */
    readonly request: (actor: string, text: string) => Record<string, unknown>;
    /** A teammate's newest turns (`session read`): the context read's own rules, redaction, limits and audit. */
    readonly sessionRead: (actor: string, args: {
        session_id?: unknown;
        turns?: unknown;
    }) => Record<string, unknown>;
    /** Put a line into a teammate's session, marked as the assistant's. */
    readonly sessionPrompt: (actor: string, prompt: AssistantPrompt) => Record<string, unknown>;
    /** Canonical identifiers for this team (`teamId`, `canvas`, audit team), used by `api` to refuse cross-team queries/bodies. */
    readonly teamIds?: () => readonly string[];
    /** This team's own projected `a2a_user` audit rows (`GET /__dsh_a2a/superagent/assistant-calls`). */
    readonly assistantCalls?: (limit?: number) => Record<string, unknown>;
    /** Closed list of registered write routes for `a2a_user api`; defaults to `ASSISTANT_API_WRITE_ROUTES` (`[]`). Only tests override. */
    readonly apiWriteRoutes?: readonly string[];
    /** Handlers for registered write routes; absent in production while `ASSISTANT_API_WRITE_ROUTES` is empty. */
    readonly apiWriteHandlers?: Readonly<Record<string, AssistantApiWriteHandler>>;
}
/** The `state` sections an assistant may ask for: what the team is doing, not how the host is set up or what it has seen. */
export declare const ASSISTANT_STATE_SECTIONS: readonly ["health", "threads", "tickets"];
/** How many rows of one `state` section one call returns at most, newest first; `counts` says how many there were. */
export declare const ASSISTANT_STATE_ROWS = 50;
/** The size an answer of `state` or `decisions` stays within, whatever the team holds: rows are dropped, never the answer. */
export declare const ASSISTANT_ANSWER_BYTES = 120000;
/** The longest text of one field in those answers; longer is cut and marked. A report summary is cut at `summaryMax` instead. */
export declare const ASSISTANT_TEXT_MAX = 500;
/** `summaryMax`: what a report summary is cut to unless the call says otherwise, and the most it may ask for. */
export declare const ASSISTANT_SUMMARY: {
    readonly min: 20;
    readonly default: 500;
    readonly max: 2000;
};
/** The commands an owner can turn on one by one: those `a2a_user` has, other than `help` (always open) and the forbidden. */
export declare function assistantScopeCommands(): Array<{
    readonly command: string;
    readonly category: string;
}>;
/** What comes back, without any field named like a credential and without any value shaped like one. */
export declare function sweep(value: unknown, depth?: number): unknown;
/**
 * One `a2a_user` call.
 * @param deps - what the host gives it.
 * @param actor - the calling session.
 * @param raw - the tool's arguments: `{ command, args? }`.
 * @returns the answer, or why it was refused. A command runs only when it is open and its audit row has been written.
 */
export declare function runAssistantUser(deps: AssistantUserDeps, actor: string, raw: unknown): Record<string, unknown>;
