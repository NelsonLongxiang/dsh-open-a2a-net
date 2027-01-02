import { type UserSessionsDeps } from './user-sessions.ts';
import type { OnBehalfOf } from './superagent/host/owner-delegate-scope.ts';
/** The host controller cancels only the active turn and uses keepInbox: true (host 2e39e704, SessionCommands.cancel). */
export declare function bindOwnerCancel(service: unknown): ((id: string) => unknown) | undefined;
/** Validate and audit before requesting cancellation. A repeated request id returns the original outcome. */
export declare function stopOwnerSession(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived' | 'agent' | 'idem'>, input: {
    id: unknown;
    requestId: unknown;
    delegateId: string | null;
    onBehalfOf?: OnBehalfOf;
}, cancel: ((id: string) => unknown) | undefined, commit: (fields: Readonly<Record<string, unknown>>) => boolean): {
    readonly status: number;
    readonly response: Record<string, unknown>;
};
