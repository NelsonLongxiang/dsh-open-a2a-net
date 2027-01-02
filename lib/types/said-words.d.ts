/** The control characters and other line breaks out, as they are typed; and what only turns the direction of writing, as it comes along from pages and lists of files: Claude Code takes that out at the first Enter, and waits for another. */
export declare const plain: (text: string) => string;
/** Words as these programs write them down: a tab that is pasted becomes four spaces, and some signs that do not show are left out, or made one with the letter before them. So none of these tells words apart. */
export declare const asLogged: (text: string) => string;
/** Where in a session's log, from a place on, a person says such words and nothing else. */
export declare const placesOf: (harness: string, path: string, from: number, are: (words: string, hooked: boolean, key: string | undefined) => boolean) => number[];
/** One saying on its way. */
export interface Saying {
    /** Undefined where the log does not say it. */
    readonly text?: string | undefined;
    /** Undefined for one of somebody else's, and where nobody can tell which it is. */
    request?: string | undefined;
    /** This program hands it over itself: it comes into the line without its words, and its row does not say how it was said at a window. */
    readonly held?: boolean;
    /** Delivered through Claude Code's peer inbox channel: only matches `peer` rows, never window/ACP person rows. */
    readonly peer?: boolean;
    /** Where its entry in the line begins in the log. */
    place?: number;
    /** When what was taken for it was written, its entry or its row. */
    at?: number;
    /** Of one from the page: its row, or its entry in the line, may come until then. That is open while it is typed or its session has not answered, and where the log does not say what waits. */
    until?: number;
}
/**
 * What was typed stands in the log within this time at the latest. Claude Code runs a person's hooks first: until they are over it stands nowhere, and the
 * session may say meanwhile that it is at rest.
 */
export declare const LATE_MS = 30000;
export declare class SaidWords {
    private readonly harness;
    private readonly log;
    private readonly found;
    /** What has no row of its own yet, the oldest first; undefined until the log could be read. */
    private under;
    /** Those whose row has been told. */
    private readonly told;
    /** So far the log has been read. */
    read: number;
    /**
     * @param log - the session's log; undefined as long as it has none.
     * @param found - hears where the row of a saying stands, and of no place when that is in doubt.
     */
    constructor(harness: string, log: () => string | undefined, found: (request: string, place: number | undefined) => void);
    /**
     * These words are about to be typed or handed over.
     * @param size - so long the log was when it was measured for `how`.
     * @param how - `still`: the session had been at rest for so long that nothing waited there, whatever its log says; `held`: this program holds it, and hands them over.
     */
    expect(request: string | undefined, text: string, size: number, { still, held, peer }?: {
        still?: boolean | undefined;
        held?: boolean | undefined;
        peer?: boolean | undefined;
    }): Saying;
    /** The typing is over, and the log has been followed. What nobody saw arrive may still come. */
    typed(mine: Saying, arrived: boolean): void;
    /** Its session has answered for what was handed over, and the log has been followed: its row stands there, or never will. */
    answered(mine: Saying): void;
    /** Nothing was typed. An entry that was taken for it still waits. */
    withdraw(mine: Saying): void;
    /** What was taken for this one is somebody else's then, or of one before it. */
    private lost;
    /** The number of what waits at this place, or did until a moment ago. */
    numberAt(place: number): string | undefined;
    /**
     * Reads on.
     * @returns whether that went to the end of the log. What half a line there will say nobody knows yet.
     */
    follow(): boolean;
    /** Whose this is nobody can tell any more, also where its row has been told. */
    private doubt;
    /** Of the same words that are on their way at once nobody can tell which is which, and what waits without its words may be any. */
    private comes;
    private take;
    /** Nobody can tell whose these are. They may be what was typed a moment ago, at times with others in one: then the row that was told for that is somebody else's. */
    private others;
}
