export interface AcpHarness {
    /** The id src/harness.ts knows it by: `antigravity`, `claude-code`. */
    readonly id: string;
    /** The program's file on this machine; undefined when it is not installed. */
    file(home: string): string | undefined;
    /** `own`: a folder of ours for this harness alone. When `adopt` is true, open against the owner's session store with our own settings. */
    args(own: string, opts?: {
        readonly home: string;
        readonly adopt?: boolean;
    }): readonly string[];
    /** Stands in `own` at each start, whatever else that file has. */
    readonly settings?: {
        readonly path: string;
        readonly value: object;
    };
    /** Goes with session/new, session/resume and session/load. */
    readonly meta?: object;
    /** The mode in which it asks before whatever it does. Left alone, a program may decide by itself. */
    readonly asksIn?: string;
    /** All its sessions lie in one place, whoever began them: a window finds one that was opened here as well. */
    readonly onePlace?: true;
    /** Where this session writes its own log file, or undefined when absent. */
    readonly log?: (home: string, own: string, rawId: string, adopted?: boolean) => string | undefined;
}
export declare const ACP_HARNESSES: readonly AcpHarness[];
