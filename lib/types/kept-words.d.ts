/**
 * What was said to a session while it slept (#990), until the session is loaded and hears it. It is on disk: whoever said
 * it was answered that it is delivered, so a host that restarts before the session could be woken still says it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/kept-words
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm';
/** A line of the session's team, or a message with a source of its own. */
export type KeptWord = string | UserMessage;
/** How many are kept for one session: the last ones. */
export declare const KEPT_WORDS_CAP = 100;
export declare class KeptWords {
    private readonly words;
    /**
     * @param path - the file they are kept in.
     * @param warn - told of a file that could not be read or written: what is kept is then in memory only.
     */
    constructor(path: string, warn: (message: string) => void);
    /** The sessions something is kept for. */
    sessions(): readonly string[];
    has(id: string): boolean;
    /** Keep one more for the session, after what it already has. */
    keep(id: string, word: KeptWord): void;
    /** What is kept for the session, in order. It stays kept. */
    of(id: string): readonly KeptWord[];
    /**
     * Keep the first word that `is` this one no longer.
     * @returns whether there was one.
     */
    drop(id: string, is: (word: KeptWord) => boolean): boolean;
    /** What is kept for the session, in order; it is not kept any longer. */
    take(id: string): readonly KeptWord[];
}
