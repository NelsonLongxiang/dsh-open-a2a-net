/**
 * #1477 3b-3a: A's `POST /a2a/relay-result`, where B's signed final result for a task A sent through a relay arrives,
 * carried by the relay or sent straight here (docs/design/1477-relay-result.md). A takes it on its own records only: the
 * task row names the grant it went under and B's pairing here, that grant is in force here with A as the sender, and the
 * signature holds under the key A pinned for B. A then settles the row by the same path as a receipt on `/a2a/direct`, and
 * answers a repeat of the same result as it answered the first one. Every refusal about A's own records is the same opaque
 * 404, so a caller cannot learn which tasks or grants A holds.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-result
 */
import type { IncomingMessage } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IdempotencyStore } from '../idempotency-store.ts';
/** Results taken in per sliding minute: from one address (a relay carries many results), and in all. */
export declare const RELAY_RESULT_RATE: {
    readonly perSource: 60;
    readonly total: 240;
};
/**
 * The key a task's result is kept under, in the store /a2a/direct books its tasks in. The space keeps the two apart: no
 * task id holds one (`taskIdRefusal`), so no task sent to /a2a/direct can take this key first (#1583 review 应改 2).
 */
export declare const relayResultKey: (taskId: string) => string;
/** What A holds for a task id it sent: still owed, or ended; when it went through a relay, the grant, B's pairing and the key it pinned then. */
export interface RelayResultRow {
    readonly standing: 'owed' | 'archived';
    readonly relayGrantId?: string;
    readonly targetPairId?: string;
    readonly peerKey?: string;
}
/** How results fared here since the host started (state and net-doctor). */
export interface RelayResultCounts {
    settled: number;
    replay: number;
    conflict: number;
    refused: number;
    late: number;
}
export interface RelayResultFaceDeps {
    readonly ctx: Context;
    readonly relayGrantsPath: string;
    readonly pairedPeersPath: string;
    /** This host's audiences: its card URL and `originClaimAudiences`. */
    readonly audiences: () => readonly string[];
    /** The outbound row this host holds for a task id, owed or archived; undefined when there is none. */
    readonly row: (taskId: string) => RelayResultRow | undefined;
    readonly idempotency: Pick<IdempotencyStore, 'claim' | 'recordOutcome' | 'query' | 'releaseUncompleted'>;
    /**
     * Settle the owed row with the result, as a receipt on `/a2a/direct` signed by that key would, and tell whoever asked.
     * @param body the receipt text the result was read from: the one decoding of the request body, naming this task
     * @param publicKey the key it verified under: B's, as A pinned it
     * @param taskId the task it settles
     * @returns whether the row has ended
     */
    readonly settle: (body: string, publicKey: string, taskId: string) => boolean;
    /** Where the face counts what arrives. */
    readonly counts: RelayResultCounts;
    readonly logger?: {
        readonly info: (msg: string) => void;
        readonly warn: (msg: string) => void;
    };
    readonly now?: () => number;
}
/** The request body, up to `max` bytes. */
export declare function readBounded(req: IncomingMessage, max: number): Promise<Buffer | 'too-large' | 'body'>;
/**
 * Register `POST /a2a/relay-result`.
 * @param webServer the host's web server
 * @param d the context, the two books' paths, this host's audiences, the task rows, the idempotency store, the settler and
 * the counts
 */
export declare function registerRelayResultFace(webServer: WebServer, d: RelayResultFaceDeps): void;
