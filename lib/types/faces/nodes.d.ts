/**
 * The `/__dsh_a2a/nodes` face (docs/design/node-identity.md, slice N1).
 *
 * - GET rides the ordinary control trust (loopback or apiKey): the roster,
 *   and with `?name=` one node plus its version numbers and current layers.
 * - POST is an IDENTITY write (create / update / archive / write-core /
 *   write-mutable / rollback, bind / unbind a session — N2+N3, and track /
 *   untrack a task pointer — N6, and approve / reject a queued remote
 *   self-update — N4). §8-2 (owner ruling 2026-11-02): it requires
 *   the host's apiKey in `X-API-Key` even on loopback — a host with no
 *   apiKey refuses identity writes outright. No model tool reaches it.
 *   Same-host shell access can still edit the files; the design says so
 *   (§7) instead of pretending otherwise.
 * @module src/faces/nodes
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { NodeStore } from '../node-store.ts';
import type { NodeBinder, NodeBindings } from '../node-bind.ts';
import type { NodeTasks } from '../node-tasks.ts';
import type { NodeReviewQueue } from '../node-self.ts';
/** Identity bodies carry layers of up to 3000 CJK characters; the 10 KiB control default is too small. */
export declare const NODE_BODY_MAX_BYTES = 32000;
export interface NodeFaceDeps {
    readonly ctx: Context;
    readonly logger: {
        warn: (format: string, ...args: unknown[]) => void;
    };
    readonly nodeStore: NodeStore;
    readonly bindings: NodeBindings;
    readonly binder: NodeBinder;
    readonly tasks: NodeTasks;
    readonly reviews: NodeReviewQueue;
    readonly apiKey: () => string;
    readonly secretEqual: (a: string, b: string) => boolean;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: {
        readonly id?: unknown;
        readonly name?: unknown;
        readonly action?: unknown;
    }) => void, maxBytes?: number) => void;
}
/**
 * #282 S1: map a `/__dsh_a2a/nodes` refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export declare function nodeFaceRefusalNext(code: string): string;
/** §8-2: identity writes need the configured apiKey in the header — loopback is not enough, and no key means no identity writes. */
export declare function identityVerdict(apiKey: string, presented: unknown, secretEqual: (a: string, b: string) => boolean): {
    ok: true;
} | {
    ok: false;
    status: 401 | 403;
    code: 'api-key-required' | 'unauthorized';
    error: string;
    next: string;
};
/** One POST body → status + payload. Pure: the route below only does I/O and the identity gate. */
export declare function nodeAction(store: NodeStore, binder: NodeBinder, tasks: NodeTasks, reviews: NodeReviewQueue, raw: unknown): {
    status: number;
    payload: Record<string, unknown>;
};
/**
 * GET view: the roster with the bindings (and what each live session froze at mount), or one node
 * with its version numbers and current layers. `current` only shows a version that passes the shape
 * and sha checks (`null` otherwise) — the same reading a mount uses.
 */
export declare function nodeView(store: NodeStore, bindings: NodeBindings, binder: NodeBinder, tasks: NodeTasks, reviews: NodeReviewQueue, name: string | null, assembled?: ReadonlyMap<string, {
    core: boolean;
    mutable: boolean;
}>): {
    status: number;
    payload: Record<string, unknown>;
};
export declare function registerNodeFaces(webServer: WebServer, d: NodeFaceDeps): void;
