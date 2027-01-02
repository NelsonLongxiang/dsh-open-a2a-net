/** Visible user/assistant text reader for Codex rollouts and Pi Web session trees. Read newest first. */
export type ChatKind = 'codex' | 'pi-web';
type Fields = Record<string, unknown>;
/** What Codex asks its user without waiting for it: the call, and what it gave for each question, unchecked. */
export interface ChatAsk {
    readonly call: string;
    readonly questions: ReadonlyArray<{
        readonly title?: unknown;
        readonly options?: unknown;
    }>;
}
export interface ChatEntry {
    readonly at?: number;
    readonly role?: 'user' | 'assistant';
    readonly text?: string;
    readonly images?: number;
    readonly state?: 'working' | 'idle' | 'stopped';
    readonly why?: 'error' | 'interrupted' | 'limit';
    readonly started?: boolean;
    readonly asks?: ChatAsk;
    /** The call whose questions stand before the user now. */
    readonly accepted?: string;
    /** Which questions these words answer: the number of each (`codexQuestion`), or of a call with all it asked. */
    readonly replied?: readonly string[];
}
/** How Codex numbers a question: by its call, and its place there. */
export declare const codexQuestion: (call: string, place: number) => string;
/** The words with which Codex's own window and app hand it answers. What Codex wrote itself is cut and kept from being read as the name of a tool, as they do it. */
export declare function codexReply(call: string, answers: ReadonlyArray<{
    readonly place: number;
    readonly question: string;
    readonly answer: string;
}>): string;
export declare const inStep: (text: string, agents: boolean) => string;
/** The words without that line; undefined for what has none. */
export declare const fromStep: (text: string) => string | undefined;
/** The words of a row that a hook put there so. */
export declare const saidInStep: ({ type, role, content }: Fields) => string | undefined;
/** Pi Web stores a parent-linked tree; each backward scan starts at the current leaf and follows parentId. */
export declare function chatReader(kind: ChatKind): (row: Fields) => ChatEntry;
export {};
