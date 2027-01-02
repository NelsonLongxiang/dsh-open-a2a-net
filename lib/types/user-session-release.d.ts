import { type OwnerPromptInput, type OwnerPromptMode, type UserRefusal, type UserSessionsDeps } from './user-sessions.ts';
export declare const RELEASE_POLL_MS = 60000;
type Actor = OwnerPromptInput['delegate'];
type Audit = (extra: Readonly<Record<string, unknown>>) => boolean;
type Condition = {
    readonly kind: 'idle';
    readonly minutes: number;
} | {
    readonly kind: 'at';
    readonly at: number;
};
interface ReleaseInfo {
    readonly release: string;
    readonly id: string;
    readonly condition: Condition;
    readonly then: OwnerPromptMode;
    readonly expiresAt: number;
    readonly armedBy: Actor;
    readonly sha256: string;
    readonly chars: number;
    readonly requestId?: string;
    readonly requestKey: string;
}
type Active = ReleaseInfo & {
    readonly state: 'armed' | 'releasing';
    readonly text: string;
    readonly callerTaint: string;
};
type Terminal = ReleaseInfo & {
    readonly state: 'released' | 'failed' | 'unknown' | 'withdrawn' | 'expired' | 'cancelled';
    readonly finishedAt: number;
    readonly code?: string;
};
type Release = Active | Terminal;
export interface ReleaseStorage {
    read(): unknown;
    write(rows: readonly Release[]): void;
}
export interface ReleaseHost {
    readonly deps: UserSessionsDeps;
    readonly delegateActive: (id: string) => boolean;
    /** Ask a seat that is not loaded to be loaded. */
    readonly wake?: ((id: string) => void) | undefined;
    readonly auditTimer: Audit;
    readonly warn: (message: string) => void;
    readonly now?: () => number;
}
/** Keep user releases in a private file replaced atomically on the same filesystem. */
export declare function releaseFile(path: string): ReleaseStorage;
export declare class OwnerReleases {
    private readonly storage;
    private readonly host;
    private rows;
    private readonly idleSince;
    private readonly now;
    private unavailable;
    constructor(storage: ReleaseStorage, host: ReleaseHost);
    list(id?: string): UserRefusal | {
        ok: true;
        releases: {
            code?: string | undefined;
            release: string;
            id: string;
            when: string;
            then: OwnerPromptMode;
            state: "cancelled" | "failed" | "unknown" | "expired" | "withdrawn" | "armed" | "released" | "releasing";
            expires_at: string;
            chars: number;
            sha256: string;
        }[];
    };
    /** Whether a release waits to fire into the seat. */
    armed(id: string): boolean;
    arm(fields: Readonly<Record<string, unknown>>, actor: Actor, callerTaint: string, audit: Audit): UserRefusal | {
        replayed: boolean;
        code?: string | undefined;
        release: string;
        id: string;
        when: string;
        then: OwnerPromptMode;
        state: "cancelled" | "failed" | "unknown" | "expired" | "withdrawn" | "armed" | "released" | "releasing";
        expires_at: string;
        chars: number;
        sha256: string;
        ok: true;
    } | {
        code?: string | undefined;
        release: string;
        id: string;
        when: string;
        then: OwnerPromptMode;
        state: "cancelled" | "failed" | "unknown" | "expired" | "withdrawn" | "armed" | "released" | "releasing";
        expires_at: string;
        chars: number;
        sha256: string;
        ok: true;
    };
    withdraw(id: unknown, actor: Actor, audit: Audit): UserRefusal | {
        code?: string | undefined;
        release: string;
        id: string;
        when: string;
        then: OwnerPromptMode;
        state: "cancelled" | "failed" | "unknown" | "expired" | "withdrawn" | "armed" | "released" | "releasing";
        expires_at: string;
        chars: number;
        sha256: string;
        ok: true;
    };
    /** Forget a previous idle interval even if a complete turn ran between timer ticks. */
    noteStatus(id: string): void;
    /** Run one synchronous timer tick. Persist each attempt before invoking any delivery. */
    tick(): void;
    private advance;
    private finish;
    private put;
    private save;
}
export {};
