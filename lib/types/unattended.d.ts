/** What was thrown, with the place it came from, for the log. */
export declare const thrown: (error: unknown) => string;
/**
 * Do such work. What goes wrong in it has nobody to go to: the log is told.
 * @param log - the log.
 * @param what - names the work there.
 * @param work - begins at once; what it returns is waited for.
 */
export declare function unattended(log: {
    warn(format: string, ...args: unknown[]): void;
}, what: string, work: () => unknown): void;
