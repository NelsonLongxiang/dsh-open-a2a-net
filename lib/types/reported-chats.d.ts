/**
 * Opt-in indexed session readers (Codex and Pi Web) for `a2a-net user report`.
 * Only local verified files are read; neither the host nor any browser names a path.
 * Only a session in the latest report can be opened, and its identity and location are rechecked on each read.
 */
import { type Stats } from 'node:fs';
import { type ChatKind } from './session-chat-log.ts';
import type { OwnerMatter, ReportedSession } from './machine-reports.ts';
export interface PiServer {
    readonly pid: number;
    readonly nextPid: number;
    readonly port: number;
}
export interface IndexedChatReader {
    sessions(home: string, skip?: string[], only?: string): Promise<ReportedSession[]>;
    /** Snapshot path from the latest report; delivery still rechecks log() against the current index. */
    reportedPath(home: string, id: string): string | undefined;
    log(home: string, id: string): string | undefined;
    /** The folder a reported session works in. */
    folder(id: string): string | undefined;
    /** What a reported session of Codex asks its user without waiting for it. */
    asks(id: string): CodexAsks | undefined;
    /** Whether a reported session asks something that its last row did not tell, or no longer asks what it told. */
    news(): boolean;
    /** Local loopback server info for Pi Web, never included in the machine report. */
    piServer(home: string): PiServer | undefined;
}
/** Verify that `path` is a single-link regular file strictly inside `root`, without following symlinks. */
export declare function regularFile(root: string, path: string): Stats | undefined;
/**
 * What Codex asked in one log and nobody has answered. It works on meanwhile and may ask again, so a question is over when it was answered, or when its user has
 * said something else since. A log is only ever written on to: what was read of it once is not read again.
 */
export declare class CodexAsks {
    private readonly root;
    readonly path: string;
    private end;
    private told;
    /** By the call that asks: the questions the log has no answer to, whether they stand before the user yet, and which were answered or passed over from here. */
    private readonly open;
    constructor(root: string, path: string);
    /** What can be answered now. */
    now(): readonly OwnerMatter[];
    /** The same, for the row of its session. */
    tell(): readonly OwnerMatter[];
    news(): boolean;
    /** Questions of a call were answered or passed over from here, or (`false`) were not after all. The log tells of an answer when it is taken up, and never of one passed over. */
    over(key: string, ids: readonly string[], are?: boolean): void;
    private read;
    private take;
}
/**
 * The turn Codex is in, as the end of its log tells it: its number, and whether a command `runs` in it. Undefined when it is in none. What a turn began beside the talk
 * may end long after it: its row stands in a later turn then and has the number of the earlier one. One that began further back than is read here shows by its other rows;
 * where none of those tells it either, it is the one with the number `known`, if that is given.
 */
export declare function codexTurn(path: string, known?: string): {
    readonly id: string;
    readonly runs: boolean;
} | undefined;
export declare function indexedReader(kind: ChatKind, startedIn: (cwd: string, names: string[]) => boolean): IndexedChatReader;
