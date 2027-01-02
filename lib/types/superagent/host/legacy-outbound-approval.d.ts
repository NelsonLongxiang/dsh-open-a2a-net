import type { StoredCard } from './decisions.ts';
import { type OutboundRecord } from './outbound.ts';
export interface LegacyApproval {
    at: string;
    team: string;
    message: string;
    digest: string;
}
export declare function legacyOutboundApproval(record: Readonly<OutboundRecord>, card: StoredCard | undefined, team: string, now: number): LegacyApproval | undefined;
