import { type DshOpenDeps } from './dsh-open.ts';
import type { MachineAsks } from './machine-asks.ts';
import { type MachineReports } from './machine-reports.ts';
import type { DeferredOwnerProof } from './superagent/host/owner-proof.ts';
import { PromptIdempotency } from './user-sessions.ts';
export interface HeldOutcome {
    readonly status: number;
    readonly response: Record<string, unknown>;
    readonly auditRefused?: true;
}
export interface HeldDeps {
    readonly reports?: MachineReports;
    readonly asks: MachineAsks;
    readonly stopIdem: PromptIdempotency;
    readonly answerIdem: PromptIdempotency;
    readonly openIdem: PromptIdempotency;
    readonly renameIdem: PromptIdempotency;
    readonly recallIdem: PromptIdempotency;
    readonly modelIdem: PromptIdempotency;
    readonly letsIdem: PromptIdempotency;
    readonly asksIdem: PromptIdempotency;
    readonly dshOpen?: DshOpenDeps;
    readonly warn?: (message: string) => void;
    readonly auditRefusal: (proof: DeferredOwnerProof, action: string, target: unknown, requestId: string, code: string) => void;
}
export interface ReqIds {
    readonly auditRequestId: string;
    readonly clientRequestId?: string;
}
export declare function heldStop(d: HeldDeps, proof: DeferredOwnerProof, id: string, reqId: ReqIds): Promise<HeldOutcome>;
/** Rename a session on another machine (`claude-code`, `antigravity`, `codex`, or `pi-web`). Never logs or audits the name text itself. */
export declare function heldRename(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/** Recall one queued message of the owner's, or of an agent the session is open to, on another machine (`codex`, held ACP, etc.). Never logs text or content hash. */
export declare function heldRecall(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/**
 * Opens a session of another machine to an agent of the owner's, or closes it again. Only the owner opens one, from a browser that may speak there, and with a delegate of theirs:
 * what the agent says comes with the same one. Whoever may bring their words may close it. That is written down here first: a machine that cannot be reached now does it with its next report.
 */
export declare function heldLets(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/** Whether the owner is asked before each step of a session that was opened from here: only they say so, and from a browser that may speak there. */
export declare function heldAsks(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/** What a session in a window of another machine can run on, and what it runs on now. */
export declare function heldModels(d: HeldDeps, proof: DeferredOwnerProof, id: string, requestId: string): Promise<HeldOutcome>;
/** Gives a session in a window of another machine a model of its list, with a thinking level. */
export declare function heldModel(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/** An `option` for an approval that a held session waits for, or `answers` to what a session in a window asks its user. */
export declare function heldAnswer(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
/** Open a session of this host (`harness: 'dsh'`), or one on a machine whose report program runs with `--open`, where the browser has to be known. */
export declare function heldOpen(d: HeldDeps, proof: DeferredOwnerProof, f: Record<string, unknown>, reqId: ReqIds): Promise<HeldOutcome>;
