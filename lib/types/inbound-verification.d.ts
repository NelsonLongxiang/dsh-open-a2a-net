/** Bounded completion gate for inbound request verification. */
import type { IncomingMessage } from 'node:http';
import type { Admission } from './task-auth.ts';
import { type OriginClaimVerdict } from './origin-claim.ts';
export declare const WIRE_ERROR_INBOUND_VERIFICATION = -32011;
export declare function hasOriginClaimFields(req: Pick<IncomingMessage, 'headers'>): boolean;
export declare function completeInboundVerification(work: () => Promise<OriginClaimVerdict>, timeoutMs?: number): Promise<OriginClaimVerdict>;
export declare function verifiedInboundAdmission(claim: OriginClaimVerdict, present: boolean, requireBound: boolean, admit: (signerKey: string | undefined) => Admission): {
    ok: true;
    admission: Admission;
} | {
    ok: false;
    reason: string;
};
