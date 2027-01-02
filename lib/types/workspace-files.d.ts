/**
 * The files of a session's working folder, for its owner to look at: nothing is written, and nothing outside the folder is told.
 * A path may stand as the session wrote it: from its folder on, whole, or from the home folder on (`~/…`). No link is followed.
 * A file the session itself handed over may lie anywhere, for whoever the owner allowed that.
 * @module @nelsonlongxiang/dsh-open-a2a-net/workspace-files
 */
import { type Stats } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { PageEvent } from './session-events-page.ts';
export declare const BYTES_MOST: number;
/** A file of another machine comes in pieces of this size. */
export declare const FILE_PIECE_BYTES: number;
export declare class FileRefusal extends Error {
    readonly status: number;
    readonly code: string;
    readonly more: object;
    constructor(status: number, code: string, message: string, more?: object);
}
export declare const typeOf: (name: string) => string;
/** `anywhere`: a file the session handed over, wherever it lies. The others are for the cases: another home folder and another system than those here. */
export interface Here {
    readonly anywhere?: boolean;
    readonly home?: string;
    readonly platform?: string;
}
export interface Found {
    readonly root: string;
    readonly real: string;
    readonly way: string;
    readonly stat: Stats;
}
/** What a path leads to in a session's folder: where it really is, and its way from the folder on with `/` between the names. */
export declare function find(folder: string, path: string, { anywhere, home, platform }?: Here): Found;
/** Whether words name a file by this path, whole and not as a part of a longer one. A link may have some signs of it as `%20`. */
export declare function namesPath(text: string, path: string): boolean;
/** Whether a session handed a file over in this event of its log: by naming it in an answer, or as DSH's `present` does it. What it thought or gave to a tool does not count. */
export declare function handsOver({ type, data }: PageEvent, path: string): boolean;
/**
 * Look at what a session has at a path: in one of its folders, or elsewhere, when whoever asks may have such files (`may`) and the session handed this one over at the place they name.
 * @param get - `lookInto` or `openFile`.
 * @param o.folders - its folders, the one it works in first.
 * @param o.from - where a path that names no folder at its beginning may start: first where the session stood, undefined when nobody knows; then guesses, which count only for what lies in its folders. Without any it starts in each of them.
 * @param o.handed - whether the session handed it over; undefined when no place was named.
 * @returns what `get` found, and whether it lies `beyond` the folders.
 */
export declare function ofSession<Got>(get: (folder: string, path: string, here?: Here) => Got | Promise<Got>, path: string, { folders, from, may, handed }: {
    readonly folders: readonly string[];
    readonly from?: Iterable<string | undefined>;
    readonly may: boolean;
    readonly handed: (() => boolean | Promise<boolean>) | undefined;
}): Promise<{
    readonly got: Got;
    readonly beyond: boolean;
}>;
export interface Entry {
    readonly name: string;
    readonly kind: 'file' | 'folder' | 'other';
    readonly bytes?: number;
    readonly mtimeMs?: number;
}
export type Shown = {
    readonly folder: string;
    readonly path: string;
} & ({
    readonly kind: 'folder';
    readonly entries: readonly Entry[];
    readonly cut?: true;
} | {
    readonly kind: 'file';
    readonly bytes: number;
    readonly mtimeMs: number;
    readonly type: string;
    readonly absolutePath: string;
    readonly version: string;
} | {
    readonly kind: 'other';
});
/** What there is at a path: of a folder its names, the folders first; of a file what is known without reading it. */
export declare function lookInto(folder: string, path: string, here?: Here): Promise<Shown>;
export interface AboutFile {
    readonly path: string;
    readonly name: string;
    readonly absolutePath: string;
    readonly bytes: number;
    readonly mtimeMs: number;
    readonly version: string;
    readonly type: string;
}
export interface OpenFile extends AboutFile {
    readonly fd: number;
}
/** A file, open to be sent. */
export declare function openFile(folder: string, path: string, here?: Here): OpenFile;
/** The bytes a `Range` asks for, from the first up to and without the last: all when it asks for none in particular; undefined when the file has none of them. */
export declare function partOf(range: string | undefined, bytes: number): {
    readonly from: number;
    readonly to: number;
    readonly part: boolean;
} | undefined;
/** The same of a request for a file: one that goes on (`If-Range`) with a file that was changed since gets all of the new one. */
export declare const partAsked: (range: string | undefined, had: string | undefined, { bytes, mtimeMs, version }: AboutFile) => ReturnType<typeof partOf>;
/** Send these bytes of an open file as the answer's body, and close it. The connection is cut when there are not so many any more: what came is not to be taken for the whole. */
export declare function sendPart(fd: number, { from, to }: {
    readonly from: number;
    readonly to: number;
}, res: ServerResponse): void;
