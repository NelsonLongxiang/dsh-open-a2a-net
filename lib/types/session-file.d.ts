export interface SessionFileOptions<T> {
    readonly path: string;
    /** What is in it, as the log calls it. */
    readonly what: string;
    /** Told of a file that could not be read or written: the map is then in memory only. */
    readonly warn: (message: string) => void;
    /** What of a value goes into the file; all of it, when this is left out. */
    readonly write?: (value: T) => unknown;
    /** What a value in the file is; one that this knows nothing of is left out. Taken as it stands, when this is left out. */
    readonly read?: (value: unknown) => T | undefined;
}
export declare class SessionFile<T> extends Map<string, T> {
    private readonly options;
    /** Whether the file has what the map has, as far as the last change to it goes. */
    kept: boolean;
    constructor(options: SessionFileOptions<T>);
    set(id: string, value: T): this;
    delete(id: string): boolean;
    /** Everything in it at once, and written once. */
    replace(entries: Iterable<readonly [string, T]>): void;
    private save;
}
