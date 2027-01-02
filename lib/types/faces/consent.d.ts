/**
 * `/__dsh_a2a/superagent/consent` (#967 G2/G3): browser-owner-only UI face for structured consent decisions.
 *
 * - `GET`: lists pending/decided structured consent records (optional `?session=<id>`).
 * - `POST { kind, proposalId, contentHash, decision: 'approve' | 'reject' }`: records a browser owner UI decision.
 *   Owner delegates (`proof.delegate !== undefined`) are explicitly refused with 403 (`owner-ui-only`): only a
 *   logged-in browser owner may confirm or reject structured consent proposals.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/consent
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type ConsentDecision, type ConsentRecord, type StructuredConsentGate } from '../superagent/host/consent-gate.ts';
/** #282 S1: map a consent-face refusal code to one concrete next step the caller can take. */
export declare function consentRefusalNext(code: string): string;
export interface ConsentFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void;
    readonly enabled: () => boolean;
    readonly gate: StructuredConsentGate;
    /** #967: close the records of proposals that are over, before the owner is shown them or decides one. */
    readonly closeDead?: () => void;
    /** #852 D-2: told once after each decision that was recorded; whatever it does or throws never changes the answer. */
    readonly onDecided?: (record: ConsentRecord, decision: ConsentDecision) => void;
}
export declare function registerConsentFace(server: WebServer, d: ConsentFaceDeps): void;
