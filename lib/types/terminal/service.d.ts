import { type End } from './ledger.ts';
import { type Action, type Reply } from './protocol.ts';
import { type Binding, type Policy } from './settings.ts';
export interface Principal {
    handle: string;
    publicKey: string;
}
export interface Screen {
    text: string;
    totalLines: number;
    lineBegin: number;
    lineEnd: number;
    truncated: boolean;
    programs?: 'observed' | 'none-observed' | 'unknown';
}
/** Only structured cleanup evidence crosses the bridge. Never expose a backend error or input. */
export declare class TerminalOpenFailure extends Error {
    readonly cleanup: End;
    constructor(cleanup: End);
}
export interface BashSession {
    /** Local diagnostic only. The verification script must not test detached children on an unwrapped PTY. */
    readonly nestedPty?: boolean;
    online(): boolean;
    send(text: string, submit: boolean): Promise<string>;
    interrupt(): Promise<void>;
    read(offset: number, count: number): Promise<Screen>;
    close(): Promise<End>;
}
export interface TerminalDeps {
    ledger: string;
    /** Host elapsed milliseconds. Independent of the signature, registration, ledger and process clocks. */
    idleClock?: () => number;
    policy(team: string): Policy;
    /** Re-check the live deposit, seat key and current effective roster, including after waiting in a queue. */
    admits(team: string, caller: Principal): boolean;
    present(team: string, handle: string): boolean;
    open(team: string, binding: Binding, folder: string, ended: (end: End) => void, allowed: () => boolean): Promise<BashSession>;
}
export declare class TerminalService {
    private readonly d;
    private book?;
    private readonly live;
    private readonly queues;
    private readonly incidents;
    private readonly lastScreens;
    private readonly salt;
    private pending;
    private readonly opening;
    private disposed;
    constructor(d: TerminalDeps);
    private elapsed;
    private enqueue;
    request(who: Principal, a: Action): Promise<Reply>;
    private ledger;
    /** The member's own transcript stays idle. Hold its runtime from before DSH opens through the last close. */
    hosts(sessionId: string): boolean;
    private start;
    private status;
    /** Fingerprints live only for this hand in this process. No raw command or offline guessable digest in the DB. */
    private tag;
    private act;
    private type;
    private end;
    dispose(): Promise<void>;
}
