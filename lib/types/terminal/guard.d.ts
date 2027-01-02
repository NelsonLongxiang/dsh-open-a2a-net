import type { End } from './ledger.ts';
import type { Binding } from './settings.ts';
export declare class Guard {
    private readonly binding;
    readonly nestedPty: boolean;
    readonly shellPath: string;
    readonly shellArgs: string[];
    private readonly control?;
    private readonly until;
    private family?;
    private startup?;
    private observed?;
    static prepare(binding: Binding, directory: string, folder: string): Promise<Guard>;
    constructor(binding: Binding, directory: string, folder: string, nestedPty?: boolean);
    private state;
    ready(pid: unknown): Promise<void>;
    private sample;
    poll(): Promise<End | undefined>;
    /** Last process sample, including background jobs. A missing child cannot prove a shell builtin has finished. */
    get programs(): 'observed' | 'none-observed' | 'unknown';
    /** Request cleanup by the supervisor before asking DSH to release ConPTY. No PID-based kill. */
    stop(): Promise<End>;
    confirm(end: End): Promise<End>;
    release(): void;
}
