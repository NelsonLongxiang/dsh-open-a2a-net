/**
 * The files of a session on another machine, for its owner to look at from here. The report program there reads them (`a2a-net user report --files`),
 * by the rules this host has for its own sessions (`workspace-files.ts`), and brings them in pieces. They pass through this host's memory and are kept nowhere.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-files
 */
import type { ServerResponse } from 'node:http';
import type { MachineAsks } from './machine-asks.ts';
import { partAsked, type AboutFile, type Entry } from './workspace-files.ts';
/** How much of a file goes out at a time: the line of a machine may be a slow one. */
export declare const AWAY_BYTES_MOST: number;
/** What a machine is asked of a file: what there is (`look`); or its head and the first piece of what a request wants (`range`, `had`); or a further piece (`from`, `to`, `version`). */
export interface FileAsked {
    readonly path: string;
    /** Where in its log the session handed the file over, as the page of the session has it. */
    readonly at?: number;
    /** Whether whoever asks may have what a session handed over from elsewhere, too. */
    readonly beyond: boolean;
    readonly look?: true;
    readonly range?: string;
    readonly had?: string;
    readonly from?: number;
    readonly to?: number;
    readonly version?: string;
}
/** @property gone - whether whoever asks has gone away meanwhile. */
export interface Away {
    readonly asks: MachineAsks;
    readonly reporter: string;
    readonly machine: string;
    readonly session: string;
    readonly file: Pick<FileAsked, 'path' | 'at' | 'beyond'>;
    gone(): boolean;
}
/** An older report program may still mark a file or folder `sealed: true` and refuse with 403 `sealed`. */
type AwayEntry = Entry & {
    readonly sealed?: true;
};
export type AwayShown = {
    readonly folder: string;
    readonly path: string;
} & ({
    readonly kind: 'folder';
    readonly entries: readonly AwayEntry[];
    readonly cut?: true;
} | {
    readonly kind: 'file';
    readonly bytes: number;
    readonly mtimeMs: number;
    readonly type: string;
    readonly absolutePath: string;
    readonly version: string;
    readonly sealed?: true;
} | {
    readonly kind: 'other';
});
/** What there is at a path, on that machine; undefined when whoever asked is gone. */
export declare function lookAway(away: Away): Promise<{
    readonly got: AwayShown;
    readonly beyond: boolean;
} | undefined>;
type Part = Exclude<ReturnType<typeof partAsked>, undefined>;
/** A file on that machine: what is known of it, and its bytes, the first of which have come with that; undefined when whoever asked is gone. */
export declare function openAway(away: Away, range: string | undefined, had: string | undefined): Promise<{
    readonly file: AboutFile;
    readonly beyond: boolean;
    send(part: Part, res: ServerResponse): void;
} | undefined>;
export {};
