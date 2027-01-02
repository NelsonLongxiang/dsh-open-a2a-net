/**
 * Validating and delivering the owner's answers to a session's open `ask_user_question` (`POST /__dsh_a2a/user/session/answer`).
 * Kept beside `user-session-model.ts` so host-free CLI callers that import `session-events-page.ts` -> `owner-asks.ts` never pull in `user-sessions.ts`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-answer
 */
import type { AskedQuestion, OwnerMatter } from './machine-reports.ts';
import type { Answered } from './owner-asks.ts';
import type { OnBehalfOf, OwnerAction } from './superagent/host/owner-delegate-scope.ts';
import { type PromptIdempotency, type UserSessionsDeps } from './user-sessions.ts';
/** Validate submitted answers against open questions; with `some`, a question may be left out: it stays open. Errors name only question id and fault, never question or answer text. */
export declare function checkAnswers(questions: readonly AskedQuestion[], raw: unknown, some?: boolean): readonly Answered[] | string;
export interface AnswerSeatDeps extends Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> {
    asked(id: string): readonly OwnerMatter[];
    deliver(id: string, key: string, answers: readonly Answered[]): unknown;
}
export interface AnswerAskInput {
    readonly id: unknown;
    readonly key: unknown;
    readonly answers: unknown;
    readonly speaker: unknown;
    readonly requestId: string | undefined;
    readonly auditRequestId: string;
    readonly delegate: {
        readonly id: string | null;
        readonly name: string;
    };
    readonly scope?: readonly OwnerAction[];
    readonly onBehalfOf?: OnBehalfOf;
}
/** Validate, audit, and deliver an owner's answers to an open `ask_user_question` (`POST /__dsh_a2a/user/session/answer`). */
export declare function answerOwnerAsk(deps: AnswerSeatDeps, idem: PromptIdempotency, input: AnswerAskInput, commit: (fields: Readonly<Record<string, unknown>>) => boolean): {
    readonly status: number;
    readonly response: Record<string, unknown>;
};
