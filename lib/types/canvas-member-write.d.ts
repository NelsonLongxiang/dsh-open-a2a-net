/**
 * One canvas member write (#808): the checks the canvas route's add-member runs, shared with the team builder's blueprint
 * (`canvas.member.add`), so a member the owner agrees to in the builder session passes exactly the gate a member added in
 * the workbench does: a joined local session, or a zone-qualified remote ref with its owner proof, or a CLI handle with its
 * home pinned; the superagent team canvas refusal; the reserved-name check. Nothing here is a second admission path: the
 * member it writes is the explicit canvas record the cross-host admission already reads (src/task-auth.ts).
 * @module @nelsonlongxiang/dsh-open-a2a-net/canvas-member-write
 */
import { type CanvasStore } from './canvas-store.ts';
import type { CliHomeDecision } from './cli-home.ts';
export interface CanvasMemberWriteDeps {
    readonly canvasStore: Pick<CanvasStore, 'hasTeam' | 'create' | 'addMember' | 'rawMembersOf' | 'membersOf' | 'cliHomeOf'>;
    readonly canvasNameReserved: (name: string) => boolean;
    /** A local session id is a joined (or live) node here. */
    readonly localMember: (id: string) => boolean;
    readonly memberForWrite: (ref: string, peer?: unknown) => Promise<{
        ok: true;
        member: string;
        ownerKey?: string;
    } | {
        ok: false;
        error: string;
    }>;
    readonly teamCanvasRefusal?: (canvas: string, member: string) => string | undefined;
    readonly cliHomeForAdd: (handle: string, requested?: unknown) => Promise<CliHomeDecision>;
}
/** `stored: false`: every check passed but the store refused the write (a full team, a pinned owner or home); the route answers that without an error text (gh108). */
export type CanvasMemberWrite = {
    ok: true;
    member: string;
    provenance?: 'unknown';
} | {
    ok: false;
    error: string;
    stored?: false;
};
/** Add one member to a canvas (created when absent), after the same checks as the workbench route. */
export declare function addCanvasMember(d: CanvasMemberWriteDeps, name: string, id: string, options?: {
    peer?: unknown;
    home?: unknown;
}): Promise<CanvasMemberWrite>;
