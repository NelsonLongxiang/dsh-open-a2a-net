import { SessionFile } from "./session-file.js";
/** How many are kept for one session: the last ones. */
export const KEPT_WORDS_CAP = 100;
export class KeptWords {
    words;
    /**
     * @param path - the file they are kept in.
     * @param warn - told of a file that could not be read or written: what is kept is then in memory only.
     */
    constructor(path, warn) {
        this.words = new SessionFile({ path, what: 'what is kept for sleeping sessions', warn });
    }
    /** The sessions something is kept for. */
    sessions() { return [...this.words.keys()]; }
    has(id) { return this.words.has(id); }
    /** Keep one more for the session, after what it already has. */
    keep(id, word) {
        this.words.set(id, [...this.words.get(id) ?? [], word].slice(-KEPT_WORDS_CAP));
    }
    /** What is kept for the session, in order. It stays kept. */
    of(id) { return this.words.get(id) ?? []; }
    /**
     * Keep the first word that `is` this one no longer.
     * @returns whether there was one.
     */
    drop(id, is) {
        const words = this.of(id), at = words.findIndex(is);
        if (at < 0)
            return false;
        const rest = words.toSpliced(at, 1);
        if (rest.length > 0)
            this.words.set(id, rest);
        else
            this.words.delete(id);
        return true;
    }
    /** What is kept for the session, in order; it is not kept any longer. */
    take(id) {
        const words = this.words.get(id) ?? [];
        this.words.delete(id);
        return words;
    }
}
