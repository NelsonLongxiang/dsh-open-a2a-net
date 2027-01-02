/** Maximum stdout line length before the process is killed to protect host memory. */
export declare const MAX_LINE_BYTES: number;
export declare const clip: (text: string, max?: number) => string;
export declare class AcpRpcError extends Error {
    readonly code: number;
    constructor(code: number, message: string);
}
export interface AcpProcessOptions {
    readonly file: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly home: string;
    readonly cliHome: string;
    readonly label: string;
    readonly log: {
        warn(format: string, ...args: unknown[]): void;
    };
    /** Return undefined to reply with JSON-RPC -32601 (method not found). */
    readonly onRequest: (method: string, params: unknown) => Promise<unknown> | unknown;
    readonly onNotify: (method: string, params: unknown) => void;
    readonly onExit: (error?: Error) => void;
}
export declare class AcpProcess {
    private readonly options;
    private readonly child;
    private readonly pending;
    private readonly warned;
    private readonly exited;
    private resolveExited;
    private nextId;
    private dead;
    private childExited;
    private stdoutClosed;
    private drainTimer?;
    private chunks;
    private buffered;
    constructor(options: AcpProcessOptions);
    get alive(): boolean;
    get pid(): number | undefined;
    request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
    notify(method: string, params?: unknown): void;
    /** Close stdin and wait up to `graceMs` before signalling the process group (`graceMs = 0` kills promptly). */
    close(graceMs?: number): Promise<void>;
    kill(): Promise<void>;
    private signal;
    private write;
    private onStdout;
    private handleLine;
    private finish;
    private rejectAll;
    private warnOnce;
}
