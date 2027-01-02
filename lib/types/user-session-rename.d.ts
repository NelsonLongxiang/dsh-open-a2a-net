import { cleanSessionName, RENAME_NAME_MAX } from './session-name.ts';
import type { OnBehalfOf, OwnerAction } from './superagent/host/owner-delegate-scope.ts';
import { type PromptIdempotency, type UserSessionsDeps } from './user-sessions.ts';
export { cleanSessionName, RENAME_NAME_MAX };
/** DSH's `sessionTitle` service, as far as renaming uses it. */
export interface HostSessionTitle {
    rename(session: unknown, title: string): {
        readonly title: string;
    };
}
/** Read DSH's `sessionTitle` service when mounted and exposing `rename()`. */
export declare function hostSessionTitle(get: (name: string) => unknown): HostSessionTitle | undefined;
export interface RenameSeatDeps extends Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> {
    readonly sessionOf: (id: string) => unknown;
    readonly titleService: () => HostSessionTitle | undefined;
    /** Clear any manual owner `seatNames[id]` override after DSH renamed the session so list and card show the new title. */
    readonly clearSeatName?: (id: string) => void;
    readonly warn?: (message: string) => void;
}
export interface RenameOwnerInput {
    readonly id: unknown;
    readonly name: unknown;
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
/** Validate, audit (length only, never name text), and rename a live, joined DSH session. */
export declare function renameOwnerSession(deps: RenameSeatDeps, idem: PromptIdempotency, input: RenameOwnerInput, commit: (fields: Readonly<Record<string, unknown>>) => boolean): {
    readonly status: number;
    readonly response: Record<string, unknown>;
};
