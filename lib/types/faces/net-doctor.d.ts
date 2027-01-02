/**
 * #838 A: the two read-only doctor faces.
 *
 * - `GET /__dsh_a2a/net-doctor` — control-gated: this host's own effective network view and offline checks
 *   (src/net-doctor.ts). Makes no peer call.
 * - `POST /a2a/link-check` — the double-sided check: a peer that already passes the peer gates asks "how does this host
 *   see me". It can only diagnose a failure that happens AFTER verification (an audience miss, a missing admission, a wrong
 *   pinned home); a signature failure never reaches it, and is read from this host's own doctor instead. No gate says why
 *   it refused: every refusal before the answer is the same 404, so a stranger or an unconfigured caller learns nothing.
 *
 * Gate order (design §A-2). Nothing before step 4 may make an outbound request, because verifying a claim fetches the
 * caller's card from the caller's self-declared URL:
 *   1. limit by source address;   2. static key check (apiKey, or the link key for the declared caller origin);
 *   3. the declared caller URL must already be one of this host's peers;   4. only then verify the claim (body-bound) and
 *   run the full peer key gate.
 * A check with the relay headers takes steps 2 to 4 as one: the relayed claim under a grant open to check (#1477 3b-5).
 * The answer holds only facts about the verified caller. It never carries this host's socket address (NAT/forwarding would
 * leak an inner one), peer list, other peers' configuration, member rosters, or any credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/net-doctor
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import { type DoctorMissRow, type TargetCliCheckRow } from '../net-doctor.ts';
import type { RelayGrantScope } from '../relay-grants.ts';
import type { A2aPeerCard } from '../types.ts';
import type { OriginClaimResult } from './wire.ts';
/** Checks per source address in a sliding minute, and how many addresses the limiter remembers. */
export declare const LINK_CHECKS_PER_MINUTE = 30;
/** The largest body the double-sided check takes; a relay forwarding a check to this face keeps the same cap. */
export declare const LINK_CHECK_BODY_MAX = 4096;
/**
 * #282 S1: one next step for each refusal of the two doctor faces that names its cause. The link-check 404 is not among
 * them: it stays one bare answer, so that no refusal there says why, or that the face is there at all.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export declare function netDoctorRefusalNext(code: string): string;
export interface NetDoctorFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    /** This host's own report (built from live config, the home file and the recent-refusal rings). */
    readonly report: () => Record<string, unknown>;
    /** Try this host's own address as other hosts do, so that the report speaks of it as it is now. */
    readonly readOwnAddress?: () => Promise<void>;
    /** The double-sided half this host initiates: ask one configured peer how it sees us (src/index.ts linkCheckPeer). */
    readonly linkCheck?: (peer: string, options?: {
        readonly checkCli?: boolean;
        readonly withinMs?: number;
    }) => Promise<Record<string, unknown>>;
    /** #57 S3: read-only target-host evaluation of CLI handles owned by the verified caller peer (never mutates state). */
    readonly checkCli?: (args: {
        readonly handles: readonly string[];
        readonly caller: string;
        readonly callerUrl: string;
        readonly signerKey: string;
        readonly card?: A2aPeerCard;
    }) => Promise<readonly TargetCliCheckRow[]>;
    /** Step 2: the key check that makes no request (apiKey, or the link key matching the declared caller origin). */
    readonly keyPrecheck: (req: IncomingMessage) => boolean;
    /** Step 3: whether the declared caller URL is already one of this host's peers (no request). */
    readonly peerConfigured: (callerUrl: string) => boolean;
    readonly verifyOriginClaim: (req: IncomingMessage, options?: {
        readonly cli?: boolean;
        readonly rawBody?: Uint8Array;
        readonly relay?: RelayGrantScope;
    }) => Promise<OriginClaimResult>;
    readonly peerKeyAdmits: (req: IncomingMessage, rawBody?: Uint8Array) => Promise<boolean>;
    readonly boundMisses: () => readonly DoctorMissRow[];
    readonly pinnedCliHomes: () => ReadonlyArray<readonly [string, string]>;
    /** #1477 3b-5 slice 5: a check that came through a relay was answered: the caller, the grant and the relay's pairing. */
    readonly relayedCheck?: (caller: string, relay: {
        readonly grantId: string;
        readonly relayPairId: string;
    }) => void;
    readonly now?: () => number;
}
export declare function registerNetDoctorFaces(webServer: WebServer, d: NetDoctorFaceDeps): void;
