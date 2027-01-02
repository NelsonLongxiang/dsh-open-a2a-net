import { type AcpHarness } from './acp-harnesses.ts';
import { type ClosedSession, type ClosedSessionProbe } from './closed-sessions.ts';
import type { BrokenOff, Waiting } from './session-events-page.ts';
export interface AcpAsk {
    /** Names this question within its session. */
    readonly key: string;
    readonly at: number;
    /** The protocol's word for the step: `edit`, `execute`, `delete` … `other`. */
    readonly kind: string;
    readonly title: string;
    /** The command as it would run. */
    readonly command?: string;
    /** What it would write; `before` is left out for a new file. */
    readonly changes?: readonly {
        readonly path: string;
        readonly before?: string;
        readonly after: string;
    }[];
    readonly options: readonly {
        readonly key: string;
        readonly kind: string;
        readonly name: string;
    }[];
}
export interface AsksSince {
    readonly at: number;
    readonly by?: string;
}
export interface AcpSession {
    /** `<harness>:<the harness's own session id>`. */
    readonly id: string;
    readonly harness: string;
    readonly folder: string;
    /** The name it was opened with, else the harness's own title for it (`session_info_update`), else the folder's name. */
    readonly name: string;
    /** `stopped` has a `why`: it asks, it failed, or its process ended in the middle of a turn, also because this program did. */
    readonly state: 'working' | 'idle' | 'stopped';
    readonly why?: 'dialog' | 'error' | 'exited';
    /** What went wrong, in the harness's own words. */
    readonly error?: string;
    /** Since when it has been at work (only while `state === 'working'`). */
    readonly since?: number;
    /** When it last emitted a chunk or tool event while at work (only while `state === 'working'`). */
    readonly activeAt?: number;
    /** How its last turn broke off, when it did and no other has begun. */
    readonly failed?: BrokenOff;
    readonly asks: readonly AcpAsk[];
    /** Whether a person is asked before a step that needs consent; otherwise this program says yes to each. */
    readonly asksFirst: boolean;
    /** Since when that is so, and who chose it, where that was written down. */
    readonly asksSince?: AsksSince;
    /** Words that wait for the end of the turn. */
    readonly waits: readonly {
        readonly key: string;
        readonly text: string;
        readonly at: number;
    }[];
    /** The last thing it said: the first 2,000 characters, and when. Kept in the file too. */
    readonly said?: {
        readonly text: string;
        readonly at: number;
    };
    readonly model?: string;
    readonly effort?: string;
    readonly context?: {
        readonly used: number;
        readonly window: number;
    };
    /** Whether its process runs. */
    readonly running: boolean;
    /** Live child process id while running (local machine only; never sent over the wire). */
    readonly pid?: number;
    /** When something last happened in it. */
    readonly mtimeMs: number;
}
export declare class AcpRefusal extends Error {
    readonly code: 'harness' | 'folder' | 'name' | 'not-signed-in' | 'unknown-session' | 'busy' | 'in-window' | 'model' | 'option' | 'request-id-conflict' | 'queue-full' | 'failed';
    constructor(code: 'harness' | 'folder' | 'name' | 'not-signed-in' | 'unknown-session' | 'busy' | 'in-window' | 'model' | 'option' | 'request-id-conflict' | 'queue-full' | 'failed', message: string);
}
export interface AcpSessionsOptions {
    readonly dir: string;
    readonly home: string;
    readonly log: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly changed?: (id: string) => void;
    readonly now?: () => number;
    /** Hears of each word right before its session is given it. What it gives back is called once the session has answered, or cannot any more. */
    readonly handed?: (id: string, word: {
        readonly text: string;
        readonly at: number;
        readonly request_id?: string;
    }) => (() => void) | undefined;
    readonly idleMs?: number;
    readonly most?: number;
    readonly handshakeMs?: number;
    readonly stopMs?: number;
    readonly closeMs?: number;
    readonly harnesses?: readonly AcpHarness[];
    /** Optional allowlist validator called on both `open` and idle `resume` (guards against directory-swap TOCTOU). */
    readonly validateFolder?: (folder: string) => string | undefined;
    /** Read-only probe for closed native sessions and open-window checks (injectable in tests). */
    readonly closedProbe?: ClosedSessionProbe;
    /** Whether the owner still lets this agent speak to that session, for the delegate its words came with, and by the opening they were said under; undefined as long as nobody can tell. */
    readonly lets?: (id: string, agent: string, by: string | undefined, opened: number | undefined) => boolean | undefined;
}
export interface AcpImageRef {
    readonly path: string;
    readonly type: string;
}
/** Whose words these are when they are not the owner's, and when that was opened which let them in. */
interface AcpAgent {
    readonly id: string;
    readonly name: string;
    readonly opened?: number;
}
export declare class AcpSessions {
    private readonly opt;
    private readonly dirKey;
    private readonly lock;
    private readonly store;
    private readonly live;
    private readonly procs;
    private readonly closing;
    private readonly adopting;
    private readonly sweepTimer;
    private readonly now;
    private readonly idleMs;
    private readonly most;
    private readonly handshakeMs;
    private readonly stopMs;
    private readonly closeMs;
    private readonly harnesses;
    private readonly closedProbe;
    private readonly endedSignal;
    private resolveEnded;
    private reserved;
    private ended;
    private endOp?;
    static at(options: AcpSessionsOptions): Promise<AcpSessions>;
    private constructor();
    installed(): string[];
    /** Sessions of the harnesses' own that were closed, in the folders allowed here, newest first (at most 30). `leaves`: folders whose sessions are left out. */
    closed(leaves?: (folder: string) => boolean): ClosedSession[];
    /**
     * A session that somebody opened in a window goes to that window: at once when it rests, else when what was taken in is said and done. A question it waits
     * with is taken back: whoever is at the window does not see it, and the session would stay here for good.
     */
    reconcileNativeWindows(): void;
    /** What was said to it that its program has not been given yet, in the order in which it goes in: by the owner (preserving 0.8.43 text/request_id plus recallable `said`), then by agents they let speak there (`from`). */
    waiting(id: string): readonly Waiting[];
    /** Atomically remove one queued saying before it is handed to the session: the owner's own, or that of an `agent`, by its number. */
    recall(id: string, said: string, by?: string, agent?: string): {
        readonly recalled: true;
        readonly replayed?: true;
    } | {
        readonly recalled: false;
        readonly why: 'read' | 'gone';
    };
    /** Whether these words may go in still: an agent's only for as long as it may speak there; undefined as long as nobody can tell. */
    private mayGoIn;
    /** Takes back all that agents said where they may speak no more, and the session has not been given yet. @returns each of it. */
    takeClosed(): Array<{
        readonly session: string;
        readonly said: string;
        readonly agent: string;
    }>;
    /** The next of the words that wait, off its line; those that may go in no more are off it too. Those that a stop holds back stay, and those of which nobody can tell. */
    private next;
    logOf(id: string): string | undefined;
    list(): AcpSession[];
    /** Under the number of one `request` one session, also when this program was started anew before anybody heard of it. */
    open(ask: {
        harness: string;
        session?: string;
        folder?: string;
        name?: string;
        asksFirst: boolean;
        by?: string;
        model?: string;
        effort?: string;
        request?: string;
    }): Promise<string>;
    private adopt;
    /**
     * The word stands in line before this waits for anything: words said one after the other stay in that order. It `waits` for a turn that has begun: while the
     * session is only being taken up nobody knows whether there will be one, and when there is none this word tries for itself.
     */
    say(id: string, text: string, { images, ...more }?: {
        readonly request_id?: string;
        readonly by?: string;
        readonly agent?: AcpAgent;
        readonly images?: readonly AcpImageRef[];
    }): Promise<'said' | 'waits'>;
    stop(id: string): Promise<boolean>;
    /**
     * Whether a person is asked before each step from now on, or this program says yes to it. What stands open already waits for the person all the same,
     * and nothing else of the session changes: its program goes on as it is.
     * @returns what holds now, and since when; what held already keeps its time.
     */
    asks(id: string, first: boolean, by?: string): AsksSince & {
        readonly asksFirst: boolean;
    };
    answer(id: string, key: string, option: string): boolean;
    end(): Promise<void>;
    /** Goes on with what has waited since before this program began: when it begins, and again once it can be told what of an agent's may go in. */
    resumeQueued(): void;
    private startTurn;
    private noteRead;
    private buildPrompt;
    private runTurn;
    private runProcOp;
    private bootProcess;
    /** Begins a session, or takes up the one named, in the mode that asks. Without that mode there is no session: it would do things unasked. */
    private begin;
    private ensureProcess;
    private setConfigOption;
    /** Chooses the model and the thinking level of a new session. One that cannot be chosen ends the opening, and its process with it. */
    private applyOptions;
    private onRequest;
    private onNotify;
    private onExit;
    private sweepIdle;
    /** Whether a window of its own harness finds this session: one that was taken over, or one of a harness that keeps all of them in one place. */
    private windowsFind;
    /** Whether a window of its own harness has the session; undefined where that cannot be told. */
    private windowHas;
    /** One program alone writes a session: refused while a window has it, and where that cannot be told. */
    private notInWindow;
    private releaseToWindow;
    private ownPids;
    private tryResolveFolder;
    private reserveSlot;
    private closeProc;
    private clearDialog;
    private dropAsks;
    private setIdle;
    /** Write it down, with how it stands. One that was forgotten is not written again. */
    private save;
    private touch;
    private notEnded;
    private resolveFolder;
    private harness;
    private requireRecord;
    private liveFor;
    private freshLive;
    private emitChanged;
}
export {};
