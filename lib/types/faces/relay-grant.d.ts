/**
 * #1477 3b-2: the owner's entry for relay grants, `GET`/`POST /__dsh_a2a/relay-grants`. Control-gated and browser-owner
 * only, as the pairing surface is: owner-delegate tokens and API credentials are refused. GET lists this host's grants
 * (`<dsh-home>/a2a/relay-grants.json`, src/relay-grants.ts). POST takes one action, writes it to the owner audit, and only
 * then changes the book; when the audit cannot be written, nothing changes:
 * - `approve`, on the relay: `{ sourcePairId, targetPairId, scope, expiresAt, notBefore? }` makes a grant at generation 1
 *   (`notBefore` defaults to now);
 * - `approve-pair`, on the relay: the same body makes the grant and the one back at once, each naming the other as
 *   `reverseId` (#1477 3b-5): only such a pair is offered to its two hosts (`GET /a2a/relay/offers`);
 * - `confirm`, on the sender or the receiver: `{ id, role, generation, scope, notBefore, expiresAt }` and the two pairings
 *   its role names, as the relay's owner gave them (`relayPairId` with `targetPairId` on the sender, with `sourcePairId` on
 *   the receiver);
 * - `change`, on the relay: `{ id, scope?, notBefore?, expiresAt? }` makes the next generation;
 * - `revoke`, anywhere: `{ id }`, at once.
 * The owner audit names what the book writes: the rows' ids, generation and pairings. It is written once the book has taken
 * the action and before the book changes, so a refused action leaves no line (#1581).
 * The relay's forwarding (src/faces/relay-forward.ts) and the sender's and the receiver's checks read the book.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-grant
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import { PairedPeers } from '../paired-peers.ts';
import { type RelayGrantPairing } from '../relay-grants.ts';
export interface RelayGrantFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void;
    readonly relayGrantsPath: string;
    readonly pairedPeersPath: string;
    readonly logger?: {
        readonly info: (msg: string) => void;
        readonly warn?: (msg: string) => void;
    };
    readonly now?: () => number;
}
/**
 * An active pairing in `paired`, by id, as a relay grant pins it: its full key fingerprint and its pairing time.
 * @param paired this host's pairing book
 */
export declare const pairingIn: (paired: PairedPeers) => (pairId: string) => RelayGrantPairing | undefined;
/**
 * Register `/__dsh_a2a/relay-grants`.
 * @param webServer the host's web server
 * @param d the context, the control-route guard, the body reader and the two books' paths
 */
export declare function registerRelayGrantFace(webServer: WebServer, d: RelayGrantFaceDeps): void;
