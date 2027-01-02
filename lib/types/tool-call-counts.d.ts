export interface ToolCallDay {
    readonly day: string;
    readonly counts: Readonly<Record<string, number>>;
    /** The plugin observed the entire UTC day during one uninterrupted activation. */
    readonly complete: boolean;
}
export interface ToolCallCountsView {
    readonly retainedDays: number;
    readonly persisted: boolean;
    readonly days: readonly ToolCallDay[];
}
export declare class ToolCallCounts {
    private readonly path;
    private readonly now;
    private readonly warn;
    private readonly days;
    private observedThrough;
    private readonly startedAt;
    private dirty;
    constructor(path: string, now?: () => number, warn?: (message: string) => void);
    /** Count the actual invocation name once, including a root call whose handler refuses it. */
    note(name: string): void;
    /** Keep zero-call days and age out rows while the host is idle. */
    touch(): void;
    view(): ToolCallCountsView;
    private advance;
    private rows;
    private save;
}
