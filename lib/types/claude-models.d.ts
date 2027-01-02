/**
 * Claude Code's models: its picker and what it says of a change name them "Opus 5.6", its log `claude-opus-5-6`. Which thinking levels each of them has.
 * @module @nelsonlongxiang/dsh-open-a2a-net/claude-models
 */
/** Its thinking levels, lowest first, and what its picker calls them. */
export declare const EFFORTS: readonly [{
    readonly id: "low";
    readonly name: "Low";
}, {
    readonly id: "medium";
    readonly name: "Medium";
}, {
    readonly id: "high";
    readonly name: "High";
}, {
    readonly id: "xhigh";
    readonly name: "xHigh";
}, {
    readonly id: "max";
    readonly name: "Max";
}];
export type Effort = (typeof EFFORTS)[number]['id'];
/** The names its picker always has: each stands for the newest of its family there. */
export declare const ALIASES: readonly ["opus", "fable", "sonnet", "haiku"];
/** "Opus 5.6 (default)" as its log has it: `claude-opus-5-6`. A name of somebody's own is the same there. */
export declare function modelOf(name: string): string;
/** `claude-opus-5-6` as its picker has it: "Opus 5.6". */
export declare function nameOf(model: string): string;
/** The levels a model has. Its picker offers all of them for a model it does not know, and an alias stands for a new one. */
export declare function effortsOf(model: string): readonly (typeof EFFORTS)[number][];
/** The level a model begins with where nobody has chosen one. */
export declare function defaultEffortOf(model: string): Effort | undefined;
/** What Claude Code says of a change of its model or level, in its log or its window: the name of the model, the level, or both. */
export declare function choiceSaid(text: string): {
    readonly name?: string;
    readonly effort?: string;
} | undefined;
