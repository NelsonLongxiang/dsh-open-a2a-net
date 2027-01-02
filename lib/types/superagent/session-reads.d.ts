import { type BlobStore } from '../blob-store.ts';
import type { IndexedEvents } from '../session-events.ts';
/**
 * Design D11: the latest message in the session that is not host context, when a person typed it. `source` is set by the
 * host on arrival; a nudge the plugin itself sends through the same RPC is marked by its rpcId.
 * A scheduled prompt (see `isScheduledPrompt`) is never the person's message. One that arrives during a turn is passed
 * over to the message that turn answers, and never further back than the start of its own turn.
 * @param events - the session's events, oldest first.
 * @returns the person's message, or undefined when the latest such message was not a person's.
 */
export declare function personMessageFrom(events: IndexedEvents): {
    id: string;
    atMs: number;
    text: string;
} | undefined;
/**
 * A member's last turn: whether it still runs a job, and the text of its last answer.
 * @param id - the member session.
 * @param events - its events, oldest first.
 * @param jobs - DSH's jobs service, if mounted.
 * @param warn - told when the jobs registry cannot be read.
 * @returns the turn's state. A registry that cannot be read counts as background work still running (not quiet): the
 * turn end is kept, and the executor's background limit settles it later, instead of the idle being lost to a throw.
 */
export declare function memberTurnFrom(id: string, events: IndexedEvents, jobs: unknown, warn?: (message: string) => void): {
    quiet: boolean;
    text: string;
};
/**
 * End a session's running turn, whose work is over. Nobody stopped the session itself: what else it owes goes on being asked for.
 * @param agent - the session's agent, if loaded.
 * @returns true when a turn was running and is being cancelled.
 */
export declare function cancelAgentTurn(agent: unknown): boolean;
/**
 * The team's model choices: in-process sessionController.selectModel (the host's /api/session/* answers 401 without a
 * browser cookie). DSH answers with the selection it installed for the session's next request: that is the read-back.
 * @param loaded - whether the session is loaded on this host.
 * @param controller - DSH's sessionController service, if mounted.
 * @param sessionId - the session.
 * @param pick - the model.
 * @returns true when DSH installed exactly that model; otherwise it throws why.
 */
export declare function selectSessionModel(loaded: boolean, controller: unknown, sessionId: string, pick: {
    provider: string;
    model: string;
    reasoningEffort?: string;
}): Promise<boolean>;
/**
 * Decision cards C8: a proposer's files go on the file channel, granted to its team's canvas, as a2a_file_send stages them.
 * @param on - the store, this host's origin (empty until it publishes a card), the proposer's workspace, the grant target and the proposer.
 * @param paths - the files, relative to the workspace or absolute.
 * @returns the staged files, or why not.
 */
export declare function stageCardFiles(on: {
    blobStore: BlobStore;
    from: string;
    cwd: unknown;
    team: string;
    by: string;
}, paths: readonly string[]): {
    ok: true;
    files: Array<{
        sha256: string;
        size: number;
        name: string;
        ref: string;
    }>;
} | {
    ok: false;
    code: string;
    error: string;
};
