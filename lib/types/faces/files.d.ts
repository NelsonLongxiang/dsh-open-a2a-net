/**
 * #91 file channel, slice F1b (docs/design/file-channel.md §3.2, §3.4, §5): the two HTTP faces
 * over the sender host's {@link BlobStore}.
 *
 * - `GET /a2a/blob?sha256=<hex>&caller_session=<label>` — the PULL face. Admission is the same
 *   reading the delivery face gives `已验证来源`: an OriginClaim that verifies, and for a host the
 *   audience-bound (v2) form signed from a ROOT card URL whose zone covers `caller_session`; a
 *   deposited CLI identity proves its own handle. The caller must then match a live grant's `to`:
 *   the caller's own label, the signer host itself or one of its canvas teams, or a canvas team of
 *   THIS host the caller itself is a member of ({@link grantAdmits}).
 *   A refusal never says whether the blob exists. Pulls are rate-limited per proven signer.
 * - `POST /__dsh_a2a/blob?to=<team>&name=<file>[&task_id=<id>]` — the control-gated STAGE face (CLI
 *   `file send`, design §3.4): raw bytes in, a grant out. No peer can write into the store.
 * - `POST /a2a/blob-stage` — a deposited CLI identity stages a file AS ITSELF (#692 review F2): the body is one
 *   JSON line `{ to, name, task_id? }`, a newline, then the bytes, and the whole body is covered by the identity's
 *   signed, body-bound OriginClaim. The grant's sender is the handle the signature proves. The control stage face
 *   above records its grants under the operator namespace `control`: a control key proves no particular identity,
 *   so its `by` query is not taken.
 * - `POST /a2a/blob-grants` `{ op: 'list' }` | `{ op: 'revoke', sha256, to }` — a deposited CLI identity
 *   manages ITS OWN grants (market request 2026-11-14). It takes a signed, body-bound CLI OriginClaim:
 *   the sender is the handle the claim proves, never a field of the body. Revoking another sender's
 *   grant is answered as a missing one.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/files
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { Config } from '../index.ts';
import { type BlobGrant, type BlobStore } from '../blob-store.ts';
import type { CanvasStore } from '../canvas-store.ts';
import type { OriginClaimResult } from './wire.ts';
/** Pulls per proven signer (host zone or CLI handle) in a sliding minute (design §8; the FloodGuard figure). */
export declare const BLOB_PULLS_PER_MINUTE = 16;
/**
 * #282 S1: map a file-channel refusal code to one concrete next step the caller can take.
 * Keeps `not-granted` non-oracle (never hints whether a blob exists or expired).
 *
 * This catalog is shared by the pull face (GET /a2a/blob), the session tools, the control face and the signed
 * CLI stage face, so the default text must hold for every one of them. `caller: 'cli'` selects the two entries whose
 * correct action depends on WHO is calling; only the signed stage face passes it.
 */
export declare function fileRefusalNext(code: string, caller?: 'cli', reason?: string): string;
export interface FileFaceDeps {
    readonly ctx: Context;
    readonly config: Pick<Config, 'apiKey' | 'team'>;
    readonly blobStore: BlobStore;
    /** This host's origin as its card names it; '' until it publishes one. */
    readonly ownOrigin?: () => string;
    readonly canvasStore: Pick<CanvasStore, 'membersOf'> & Partial<Pick<CanvasStore, 'ownerKeyOf'>>;
    readonly verifyOriginClaim: (req: IncomingMessage, options?: {
        readonly cli?: boolean;
        readonly rawBody?: Uint8Array;
    }) => Promise<OriginClaimResult>;
    /** Whether this host knows the host that signed: a signature that holds is no more than that. */
    readonly knownHost: (req: IncomingMessage, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => Promise<boolean>;
    /** #317: the peer-face key gate — this host's apiKey, or a link key from the verified peer it belongs to. */
    readonly peerKeyAdmits: (req: IncomingMessage, rawBody?: Uint8Array) => Promise<boolean>;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void;
    readonly now?: () => number;
}
/**
 * Whether a grant's target lets this proven caller pull (design §3.2). For a HOST signer: the
 * caller's own label; the signer host itself (a grant to the whole zone); one of the signer host's
 * canvas teams (`<signer>/canvas/<name>` — that host answers for its own membership); or a canvas
 * team of THIS host (`<zone>/canvas/<name>`; another host's same-named team is a different team) of
 * which the caller ITSELF is a member. A grant to one session is not another session's, even on the
 * same host (#91 F2: the honest host's tool names the pulling session, so a mistake cannot cross
 * sessions). A CLI handle is an identity, never a zone (review of PR #208 R1): only its own grant.
 * `caller` is already proven by `signer`.
 */
export declare function grantAdmits(to: string, caller: string, signer: string, zone: string, localCanvasMembers: (name: string) => readonly string[], cli?: boolean): boolean;
/**
 * Register the pull face and the stage face on the shared web server.
 * @param d - the captures listed on {@link FileFaceDeps}.
 */
export declare function registerFileFaces(webServer: WebServer, d: FileFaceDeps): void;
/** A grant as its sender sees it: no blob path, ISO times, whether the target fetched it. */
export declare function grantView(g: BlobGrant): Record<string, string | number | boolean>;
