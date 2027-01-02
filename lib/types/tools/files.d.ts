import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Config } from '../index.ts';
import { type BlobGrant, type BlobStore } from '../blob-store.ts';
import { type OriginClaimTarget } from '../origin-claim.ts';
import type { DescriptionAlias } from '../superagent/host/tool-manifest.ts';
type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
/** Files one send may carry (one message; the FloodGuard per-transfer figure). */
export declare const FILE_SEND_MAX = 16;
/** The inbox directory under a session's workspace. */
export declare const FILE_INBOX_DIR = "a2a-inbox";
export interface FileToolsDeps {
    readonly ctx: Context;
    readonly config: Pick<Config, 'apiKey' | 'team' | 'linkKeys'>;
    readonly blobStore: BlobStore;
    /** #983: only the owning Host may admit an internal ticket grant for this local session. */
    readonly localTicketGrantAdmits?: (grant: BlobGrant, agent: Agent) => boolean;
    readonly canvasMembersOf: (name: string) => readonly string[];
    /** This host's own card URL (live: it is known only once the web server settled). */
    readonly ownCardUrl: () => string;
    readonly sessionTeamOf: (agent: Agent) => string;
    readonly a2aJoinGateRefusal: (exec: {
        agent?: {
            id: unknown;
        };
    } | undefined) => void;
    readonly routeTrunk: (args: {
        team: string;
        message: string;
        async?: boolean;
    }, agent: Agent | undefined, signal: AbortSignal) => Promise<Record<string, JsonValue>>;
    readonly peerFetch: typeof globalThis.fetch;
    readonly originClaimHeaders: (target: OriginClaimTarget) => Record<string, string>;
    /** #922: true only when `team` resolves strictly to local session(s) sharing this host's filesystem (never remote peers or CLI deposits). */
    readonly isSameHostTarget?: (team: string) => boolean;
    readonly alias?: DescriptionAlias;
}
/** Pure same-host predicate (#922): true only when `team` resolves strictly to local DSH session(s) on this host (never remote peers or CLI deposits). */
export interface SameHostTargetDeps {
    readonly resolveLocalHandle: (team: string) => string | undefined;
    readonly ownFingerprint: string;
    readonly parseLocalCanvas: (handle: string) => string | undefined;
    readonly canvasMembersOf: (name: string) => readonly string[];
    readonly isRemoteMember: (member: string) => boolean;
    readonly isLocalSessionKnown: (member: string) => boolean;
}
export declare function isSameHostFileTarget(team: string, d: SameHostTargetDeps): boolean;
export declare function createFileTools(d: FileToolsDeps): {
    registerFileSend: () => void;
    registerFileFetch: () => void;
    registerFileGrants: () => void;
    registerFileRevoke: () => void;
};
export {};
