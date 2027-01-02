/**
 * #852 option D-2: tell the proposing session what the owner decided on its structured-consent proposal.
 *
 * Today the owner clicks 同意 on the confirmation card and then has to go to the session and say something so that it calls
 * `*_apply`; the typed words only trigger it. This note does that triggering. It is **not** consent: the gate still checks
 * the exact content hash when the tool is called, the note carries no credential and none of the proposal's text (only the
 * kind, the id, the first 12 characters of the hash and the decision), and delegates, agents and models still cannot decide.
 * A session that is not loaded, or a note that cannot be delivered, changes nothing about the decision: it stands.
 */
import { type UserMessage } from '@deepseek-ai/dsh-llm';
import type { ConsentDecision, ConsentKind, ConsentRecord } from './consent-gate.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** #852 D-2: the host tells a session what the owner decided on its proposal. Host-set only; never the owner's own words, never consent. */
        'consent-notice': {
            kind: 'consent-notice';
            consentKind: string;
            proposalId: string;
            decision: string;
        };
    }
}
/** The tool that carries each kind of proposal out. */
export declare const CONSENT_APPLY_TOOL: Readonly<Record<ConsentKind, string>>;
/** The note for one decision. Its id is fixed by the proposal and the decision, so a repeat is the same message. */
export declare function buildConsentNotice(record: Pick<ConsentRecord, 'kind' | 'proposalId' | 'contentHash'>, decision: ConsentDecision): UserMessage;
export type NoticeOutcome = 'delivered' | 'no-session' | 'failed';
/** Hand the note to the proposing session if it is loaded. Never throws and never alters the decision. */
export declare function deliverConsentNotice(agentOf: (session: string) => {
    followup(message: UserMessage): void;
} | undefined, record: Pick<ConsentRecord, 'kind' | 'proposalId' | 'contentHash' | 'session'>, decision: ConsentDecision, log: (message: string) => void): NoticeOutcome;
