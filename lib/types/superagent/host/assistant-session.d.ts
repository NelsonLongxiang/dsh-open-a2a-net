import { type UserMessage } from '@deepseek-ai/dsh-llm';
import { type PromptAgent, type PromptIdempotency, type UserSessionsDeps } from '../../user-sessions.ts';
export type AssistantPromptMode = 'steer' | 'queue';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** The team's assistant putting a line into a teammate's session (`a2a_user session prompt`, #931); set by the host only. */
        'a2a-team-assistant': {
            kind: 'a2a-team-assistant';
            senderSessionId: string;
            mode: AssistantPromptMode;
        };
    }
}
/** The longest line, in Unicode code points: shorter than the owner's, an assistant nudges rather than hands over a document. */
export declare const ASSISTANT_PROMPT_TEXT_MAX = 4000;
/** The longest reason, in code points. */
export declare const ASSISTANT_PROMPT_REASON_MAX = 300;
export interface AssistantPrompt {
    readonly session_id: string;
    readonly mode: AssistantPromptMode;
    readonly text: string;
    readonly reason: string;
    readonly request_id: string;
}
/** Whether a text carries the owner's delegated-input marker, however it is spelled to the eye. */
export declare function carriesOwnerMarker(text: string): boolean;
/** @returns the prompt, or what is wrong with the arguments. */
export declare function parseAssistantPrompt(args: Record<string, unknown>): AssistantPrompt | string;
/** The message as the seat receives it. */
export declare function assistantPromptMessage(actor: string, prompt: AssistantPrompt): UserMessage;
export type SeatDelivery = {
    readonly ok: true;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
};
/** Puts a message into a loaded, joined, unarchived session: into the running turn, or queued for the next. Never stops anything. */
export declare function deliverToSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> & {
    readonly agent: (id: string) => PromptAgent | undefined;
}, id: string, message: UserMessage, mode: AssistantPromptMode): SeatDelivery;
export interface AssistantPromptDeps {
    /** Whether the session is the router or a member of this team on this host: the only ones a line may go to. */
    readonly isSeat: (session: string) => boolean;
    readonly idempotency: PromptIdempotency;
    readonly deliver: (session: string, message: UserMessage, mode: AssistantPromptMode) => SeatDelivery;
    /** Whether the assistant's own session is known to hold nothing from outside this host. */
    readonly actorClean: (actor: string) => boolean;
    /** Marks a session as holding content from outside this host. */
    readonly mark: (session: string) => void;
}
/**
 * Puts one line into one seat. The caller has written its audit row already.
 * The same request id with the same line is answered from memory; with another line it is refused.
 */
export declare function promptSeat(deps: AssistantPromptDeps, actor: string, prompt: AssistantPrompt): Record<string, unknown>;
