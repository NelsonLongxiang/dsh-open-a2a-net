/** So much of a log is read at its end when it is looked at for the first time. Two of these lines are seldom a megabyte apart. */
export declare const MODE_READ_MAX: number;
/** @returns whether the last of these lines says so; false as well for a log that says nothing of it, or cannot be read. */
export declare function asksNobody(path: string): boolean;
