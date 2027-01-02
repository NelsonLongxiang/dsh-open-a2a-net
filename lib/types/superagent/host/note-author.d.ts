/**
 * #1049: who wrote a ticket note, and how its reader is told.
 *
 * The vendored engine stays byte for byte upstream, so a note has no author there. Like the observer's answer
 * (observer-decisions.ts) and the host's automatic decision (auto-decision.ts), the host adds its own metadata to the
 * engine's existing non-authorizing `note`: `author`, set by the host at the write site from who actually called, never
 * from the note's text. Whatever the author, a note is context: it is not a person's message (`human` is never set) and it
 * cannot end, stop or widen a ticket. Only the label a member reads differs.
 *
 * Notes written before this field have no author. They read exactly as they always did (from the router, a fact that
 * grants nothing), the most restrictive wording; the host's own structural markers still identify the observer's decision
 * and the host's automatic decision among them.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/note-author
 */
import type { TicketInput } from '../upstream/dsh-superagent/src/core/index.ts';
export declare const NOTE_AUTHORS: readonly ["owner", "delegate", "observer", "router", "host"];
export type NoteAuthor = typeof NOTE_AUTHORS[number];
type NoteInput = Extract<TicketInput, {
    kind: 'note';
}>;
/** #1248: the owner delegate a request was proven with, and the person it says it acts for. Host-set from the verified credential. */
export interface OwnerProxy {
    readonly name: string;
    readonly onBehalfOf?: string;
}
/** The delegate as shown to a reader: its name, then the person it says it acts for. Names cannot close a bracket or start a line. */
export declare function proxyName(proxy: OwnerProxy): string;
/** The prefix a delegate's note carries. */
export declare function proxyNotePrefix(proxy: OwnerProxy): string;
/** How a delegate's answer or decision is signed wherever someone reads it, so it is never taken for the owner's own. */
export declare const proxySignature: (name: string) => string;
/** The delegate the host marked on a workbench message, if one sent it. Only the host writes this mark. */
export declare function proxyOfTrigger(trigger: {
    readonly actor?: {
        readonly source: string;
    };
    readonly meta?: Record<string, unknown>;
} | undefined): string | undefined;
/** A note carrying the host's author stamp. */
export interface AuthoredNote extends NoteInput {
    readonly author: NoteAuthor;
}
/** The note with its author stamped; the engine's own fields are untouched. */
export declare function authoredNote(note: NoteInput, author: NoteAuthor): AuthoredNote;
/**
 * Who a note is from. The host's structural markers win over the stamp, so an observer's decision or the host's automatic
 * decision can never be read as the owner's; an unstamped or unreadable stamp reads as the router's (legacy data).
 */
export declare function noteAuthorOf(input: NoteInput): NoteAuthor;
/** Whether a note is the observer's decision taken in place of the owner (as against the observer's plain note). */
export declare function isProxyDecisionNote(input: NoteInput): boolean;
/** A note as one line of an input card ("[superagent input]"). */
export declare function noteInputLine(input: NoteInput): string;
/** A note as one line of the notes an assignment card carries. */
export declare function noteCardLine(input: NoteInput): string;
/**
 * Stamp the note a just-finished `engine.note` added: the first note not in `known` with that text and no author yet.
 * @returns whether a note was stamped (false when the engine added none, as when the same note already existed).
 */
export declare function stampNewNote(ticket: {
    inputs: TicketInput[];
}, known: ReadonlySet<string>, text: string, author: NoteAuthor): boolean;
export {};
