import { type ClosedSession } from './closed-sessions.ts';
import { type HeldRow } from './harness-sessions.ts';
import type { Machine } from './machine.ts';
import { type MachineStatsEntry, type MachineStatsReport, type SessionMemory } from './machine-stats.ts';
import type { BrokenOff } from './session-events-page.ts';
import type { SessionGoal } from './user-sessions.ts';
/** A machine that has said nothing for so long is cut off. A session that says nothing is only idle. */
export declare const MACHINE_LOST_MS: number;
/** A machine that has said nothing for so long is forgotten. */
export declare const MACHINE_FORGOTTEN_MS: number;
export declare const REPORTS_MAX = 32;
/** So long a session stays open to an agent when its machine does not see it (`cli/lets.mjs`), and so many may be. */
export declare const LET_UNSEEN_MS: number, LETS_MAX = 200;
export { REPORT_BODY_MAX_BYTES } from './report-limits.ts';
/** How much a row says of a session's last words. */
export declare const SAID_MAX = 2000;
/** One question a session asks of a person, rebuilt field-by-field for the owner's list. */
export interface AskedQuestion {
    readonly id: string;
    readonly question: string;
    readonly header?: string;
    readonly detail?: string;
    readonly options?: ReadonlyArray<{
        readonly label: string;
        readonly description?: string;
    }>;
    readonly multiSelect?: boolean;
    readonly cut?: true;
}
/** One thing a session waits for its owner to decide. It stands until the session takes it off, whatever the session does meanwhile. */
export interface OwnerMatter {
    readonly what: string;
    readonly by?: string;
    readonly since: number;
    /** Where in its log the session said next what it is about, as a page of events counts it (`seq`). */
    readonly seq?: number;
    /** Of a session of this host: the tool call that asks, when DSH names it. */
    readonly call?: string;
    /** Issued by this plugin (or a held ACP harness) when the question/approval can be answered through POST /__dsh_a2a/user/session/answer. */
    readonly key?: string;
    readonly questions?: readonly AskedQuestion[];
    readonly until?: number;
}
/** An agent that the owner lets speak to a session of another machine, and since when. Its words come with the delegate of the owner's that this was done with (`by`). */
export interface LetIn {
    readonly id: string;
    readonly name: string;
    readonly at: number;
    readonly by: string;
}
type Let = LetIn & {
    readonly session: string;
};
/** One of them, checked. */
export declare function letIn(value: unknown): LetIn | undefined;
/** Whether the owner lets this agent speak to a session of another machine, with words that come with this delegate. */
export declare const letsIn: ({ opened }: Pick<SessionElsewhere, "opened">, agent: string | undefined, by: string | null | undefined) => boolean;
declare const TURN: readonly ["steer", "queue", "stop", "recall", "model", "asks"];
/** With the turn a session is in: `steer` puts words into it, `queue` keeps them for its end, `stop` ends it, `recall` takes back waiting owner words; and `model`, what it runs on, can be chosen; so can `asks`, whether the owner is asked before each step, of one that was opened from here. `true`, or the word for why it cannot be done. */
export type TurnWays = Partial<Readonly<Record<typeof TURN[number], true | string>>>;
/** One session of a harness, as its machine tells of it. */
export interface ReportedSession {
    /** `<harness>:<the harness's own session id>`. */
    readonly id: string;
    readonly name: string;
    readonly harness: string;
    /** `working`, `idle`, or `stopped` with a `why`: `limit`, `error`, `dialog`, `exited`. */
    readonly state: string;
    readonly why?: string;
    /** When the limit that stopped it is over, as its harness was told. */
    readonly until?: number;
    /** Since when its window has asked for leave to do something, once nobody has answered for ten minutes: the session itself may go on beside it. */
    readonly dialogSince?: number;
    /** Since when words of its owner's that wait for it could have gone in, and what keeps them out: the session itself is not at work. */
    readonly stuck?: {
        readonly since: number;
        readonly why: string;
    };
    /** When its window was closed, if the program there saw it open before; then `mute` is `exited`. */
    readonly closedAt?: number;
    /** In a window: nobody is asked before a step there, or was when a person had it there last. */
    readonly skipped?: true;
    /** Since when it has been at work. */
    readonly since?: number;
    /** When it last did something while at work. */
    readonly activeAt?: number;
    /** How its last turn broke off, when it did and no other has begun. */
    readonly failed?: BrokenOff;
    readonly waiting?: readonly OwnerMatter[];
    readonly said?: {
        readonly text: string;
        readonly at: number;
    };
    /** When something last happened in it. */
    readonly mtimeMs?: number;
    /** Its machine types the owner's words into the window it runs in; or why not: `off` (not switched on there), `window` (it runs in none that this can be done in), `exited`. */
    readonly say?: true;
    /** Present when the machine delivers owner text directly to a native client rather than window typing or ACP. */
    readonly delivery?: 'native';
    /** Present when a native client session (such as Pi Web) accepts uploaded images on its own route. */
    readonly nativeImages?: true;
    readonly mute?: string;
    /** What can be done there with the turn it is in, and why something cannot. */
    readonly ways?: TurnWays;
    /** Its machine gives files of it to the owner (`a2a-net user report --files`). */
    readonly files?: true;
    /** Its machine can rename this session from here (`POST /__dsh_a2a/user/session/rename`). */
    readonly rename?: true;
    /** Its machine keeps a standing goal for it when the owner sets one (`/goal …`), and how far that is. */
    readonly goals?: true;
    readonly goal?: SessionGoal;
    /** Present when this session is opened and managed by `a2a-net user report --open` (`HeldRow`). */
    readonly folder?: string;
    readonly asksFirst?: boolean;
    readonly asksSince?: HeldRow['asksSince'];
    readonly queued?: number;
    readonly asks?: HeldRow['asks'];
    /** Memory footprint of this session (measured process tree, shared server group, or DSH estimate). */
    readonly memory?: SessionMemory;
}
/** Whether a reported session is opened and managed by `a2a-net user report --open`. */
export declare const isHeldSession: (row: Pick<ReportedSession, "folder" | "asksFirst">) => boolean;
/** A reported session as the list takes it. `reporter` is for this host alone: who can be asked for a page of it. */
export interface SessionElsewhere extends ReportedSession {
    readonly machine: Machine & {
        readonly seenAt: number;
    };
    readonly reporter: string;
    readonly images?: true;
    /** True when the reporting machine's client supports the session rename protocol. */
    readonly renames?: true;
    /** Whether its machine lets agents speak to a session when the owner opens it to them, and to which this one is open. */
    readonly lets?: true;
    readonly opened?: readonly LetIn[];
    /** More than one report carries this session id: nobody knows on which machine it is. Its pages, prompts and files are refused. */
    readonly ambiguous?: true;
}
/**
 * What the owner can do from here with the turn of a session another machine tells of, and with its model; and whether they can open it to an agent of theirs (`lets`).
 * @param says - whether that machine waits here for words, and `does` for something to be done.
 */
export declare function turnWays(row: SessionElsewhere, says: boolean, does: boolean): TurnWays & {
    readonly lets: true | string;
};
/** One reachable machine that runs `user report --open` and can open new or closed ACP sessions in its allowed folders. */
export interface MachineOpener {
    readonly machine: Machine & {
        readonly seenAt: number;
    };
    readonly home: string;
    readonly reporter: string;
    readonly opens: readonly string[];
    readonly folders: readonly string[];
    /** The sessions closed last in those folders; not there when its program is older and goes on with none. */
    readonly closed?: readonly ClosedSession[];
}
export interface MachineReport {
    readonly machine: Machine;
    /** Which home folder on it (`homeNumber`). */
    readonly home: string;
    readonly sessions: readonly ReportedSession[];
    /** Installed openable harness ids reported by `a2a-net user report --open`. */
    readonly opens?: readonly string[];
    /** Allowed + recent working directories reported by `a2a-net user report --open`. */
    readonly folders?: readonly string[];
    /** Recent closed native sessions inside allowed folders reported by `a2a-net user report --open`. */
    readonly closed?: readonly ClosedSession[];
    /** True when the reporting machine's client supports receiving images alongside owner prompts. */
    readonly images?: true;
    /** True when the reporting machine's client supports renaming sessions. */
    readonly renames?: true;
    /** Optional machine resource sample (CPU, RAM, DSH hosts), refreshed every 15 minutes. */
    readonly stats?: MachineStatsReport;
    /** Every session that is open to an agent there, told of or not; not there when its program is older and opens none. */
    readonly lets?: readonly Let[];
}
/** The id of a session another machine tells of. */
export declare const REPORTED_ID_SHAPE: RegExp;
/**
 * Read a report. Everything in it is checked: it ends up on the owner's page. A session that is not as it should be is left out
 * and named, and does not take the others with it.
 * @returns the report and the first few that were left out, or the name of the field without which there is no report.
 */
export declare function readMachineReport(body: unknown): {
    readonly report: MachineReport;
    readonly left: ReadonlyArray<{
        readonly at: number;
        readonly field: string;
    }>;
} | string;
/** Whose report it is: one home folder on one machine. */
export declare const reporterOf: (machine: string, home: string) => string;
/** What was told last from each home. A report has all its sessions at once, so the last one stands for it whole. */
export declare class MachineReports {
    private readonly path;
    private readonly now;
    private readonly ended;
    private readonly last;
    /**
     * @param path - `<dsh-home>/a2a/machine-reports.json`; empty = memory only.
     * @param ended - whether a delegate is known to be the owner's no more: what was opened to an agent with such a one is closed.
     */
    constructor(path: string, now?: () => number, ended?: (delegate: string) => boolean);
    /** Whether this reporter has told of its sessions lately, with this delegate. */
    hears(reporter: string, by: string): boolean;
    /**
     * Take a report in place of the last one from there.
     * @returns false when too many report here to take another.
     */
    take(report: MachineReport, by: string): boolean;
    private save;
    /** What of that machine's list still stands here: not what the owner has closed, and not what was opened with a delegate that is theirs no more. */
    private open;
    /** What a machine has open by its last report, and is to close. */
    closes(reporter: string): ReadonlyArray<{
        readonly session: string;
        readonly agent: string;
        readonly at: number;
    }>;
    /** The machines on which a session may be open to an agent: those that tell of it, or have it on their list; `older`: its program opens none. */
    where(session: string, agent: string): ReadonlyArray<{
        readonly reporter: string;
        readonly machine: Machine;
        readonly older: boolean;
    }>;
    /** The owner closes a session to an agent (`on: false`): nothing here has it open any more, and a machine that cannot be reached now hears of it with its next report. Or they open it, whatever they closed before. */
    lets(session: string, agent: string, on: boolean): void;
    /** Every reported session with its machine and who told of it; those nobody has told of for too long are `lost`. */
    sessions(): readonly SessionElsewhere[];
    /** Reachable machines that advertised openable harnesses and allowed folders (`user report --open`). */
    openers(hearsDoes: (reporter: string) => boolean): readonly MachineOpener[];
    /** The name of a machine that has reported here, even if it is away now, for clearer open refusals. */
    knownAs(machineId: unknown, home: unknown): string | undefined;
    /** Machine resource snapshots from every reporting home still remembered (preserving original `at` even when >40 min stale). */
    statsEntries(): readonly MachineStatsEntry[];
}
