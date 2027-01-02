/**
 * `/__dsh_a2a/node-ops`: the control API's node operations (superagent/host/node-ops.ts). GET reads the status with the
 * control key; every POST also needs the browser owner or a live owner delegate, like the other owner-only routes.
 * POST actions: `install` (base64 tarball, or the release the node is to fetch, + sha256), `rollback` (optional backup id), `restart`; `install` and
 * `rollback` take `restart: true` to restart once the swap succeeded. A restart asks this node's own
 * `/dsh-simple-restart/api/restart` over loopback, so it inherits that plugin's supervisor checks.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/node-ops
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type NodeOps } from '../superagent/host/node-ops.ts';
/**
 * #282 S1: one next step for each refusal of this face, keyed by the refusal's `code` (and, for the four `input` refusals,
 * by which field was wrong, so each says what to send instead). It names no token, path or host.
 * @param code - the refusal's code (`input` refusals pass `input-<field>`).
 * @returns the step to take.
 */
export declare function nodeOpsRefusalNext(code: string): string;
/** A base64 tarball of up to ~30 MB. */
export declare const MAX_NODE_OPS_BODY_BYTES = 40000000;
interface NodeOpsFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: {
        id?: unknown;
        name?: unknown;
        action?: unknown;
    }) => void, maxBytes?: number) => void;
    readonly ops: NodeOps;
    /** Ask this node to restart; the tests replace the loopback call. */
    readonly restart?: (port: number) => Promise<Record<string, unknown>>;
}
/**
 * Ask this node's dsh-simple-restart route to restart it, the way a same-origin browser on this machine would.
 * @param port - the port this host serves on.
 * @param ctx - the plugin's context.
 * @returns the route's answer, with its HTTP status.
 */
export declare function loopbackRestart(port: number, ctx: Context): Promise<Record<string, unknown>>;
/**
 * Register the node operations face.
 * @param server - the host's web server.
 * @param d - what the face needs.
 */
export declare function registerNodeOpsFace(server: WebServer, d: NodeOpsFaceDeps): void;
export {};
