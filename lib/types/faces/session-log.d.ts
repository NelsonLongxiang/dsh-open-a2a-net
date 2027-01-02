/**
 * gh#77 (src/index.ts line ratchet): the two session-log faces, moved verbatim out of apply() —
 * the LOCAL transcript reader `/__dsh_a2a/session-log` and the REMOTE proxy
 * `/__dsh_a2a/remote-session-log`. Behavior unchanged; apply() hands over the captures below.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/session-log
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { Config } from '../index.ts';
import type { PeerStore } from '../peer-store.ts';
import type { A2aPeerCard } from '../types.ts';
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/session-log` and `/__dsh_a2a/remote-session-log`,
 * keyed by the refusal's `code`. Names no token, secret, file path or host.
 * @param code - the refusal's code.
 * @returns the single next step to take.
 */
export declare function sessionLogRefusalNext(code: string): string;
/** Everything the session-log faces capture from apply(). */
export interface SessionLogFaceDeps {
    readonly ctx: Context;
    readonly config: Pick<Config, 'team'>;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly scanSessionLogList: () => Array<{
        id: string;
        mtimeMs: number;
        sizeBytes: number;
    }>;
    readonly readSessionLogTail: (id: string, limit: number) => {
        ok: true;
        id: string;
        messages: Array<{
            role: string;
            text: string;
            time?: number;
        }>;
    } | {
        ok: false;
        error: string;
    };
    readonly peerStore: Pick<PeerStore, 'list'>;
    readonly peerFetch: typeof globalThis.fetch;
    /** #317 review R2: the signed, keyed headers of one peer read (OriginClaim + the target's key). */
    readonly peerRequestHeaders: (url: string, method: string) => Record<string, string>;
    readonly directoryPeerCandidates: (fetch: (url: string) => Promise<A2aPeerCard | undefined>, team: string, failures: string[]) => Promise<string[]>;
    readonly memoizedCardFetch: () => (url: string) => Promise<A2aPeerCard | undefined>;
}
/**
 * Register the local transcript reader and the remote-log proxy on the shared web server.
 * @param d - the captures listed on {@link SessionLogFaceDeps}.
 */
export declare function registerSessionLogFaces(webServer: WebServer, d: SessionLogFaceDeps): void;
