/**
 * Which harness an agent runs in: the program around the model (DSH, Claude Code, Codex, Antigravity, Pi …). An identity says
 * it of itself in its signed card, as `capabilities.harness`: readers that do not know the field still verify the card.
 * The signature keeps everybody else from changing it; that it is true the identity alone answers for. The ids are written
 * down by the client (cli/harness.mjs).
 * @module @nelsonlongxiang/dsh-open-a2a-net/harness
 */
/** A harness id read from outside this host, or undefined when the value is none. */
export declare const harnessId: (value: unknown) => string | undefined;
/** The harness a card names, or undefined: an older client names none. */
export declare const harnessOf: (card: {
    readonly capabilities?: unknown;
} | null | undefined) => string | undefined;
/** What some harnesses are called besides; the client knows the same names (cli/harness.mjs). */
export declare const ALSO: ReadonlyMap<string, string>;
/** Whether words somebody searches with mean this harness: `Claude Code` and `claude` mean claude-code, `pi` does not mean copilot. */
export declare const meansHarness: (words: string, id: string | undefined) => boolean;
